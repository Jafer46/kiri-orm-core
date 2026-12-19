import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { makeApi } from "../helpers/select-fixture.js";
import { ValidationError } from "../../src/crud/errors.js";
import { UniqueViolationError } from "../../src/crud/database-errors.js";
import { StaleDocumentError } from "../../src/global/errors.js";
import { connect, createModel, defineMixin, createReport, syncModels, transaction, __resetGlobalStateForTests } from "../../src/global/index.js";

/**
 * 0.4.0 stage 4: soft delete and default scopes. The point of these tests is that a soft-deleted
 * row - or a row outside the default scope - is missing from EVERY path the same way: reads,
 * counts, aggregates, reports, bulk writes, eager loads, relation paths in filters. Each test seeds
 * rows that must not leak, then asserts they don't.
 */
const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  ["client", "global"].map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, run: dialect.run }))
);
const ids = (rows) => rows.map((r) => r.id);

const MODELS = [
  {
    name: "author",
    softDelete: true,
    fields: { id: { type: "integer", required: true }, name: { type: "char" } },
    relations: { posts: { type: "hasMany", model: "post", foreignKey: "authorId" } },
  },
  {
    name: "post",
    softDelete: true,
    version: true,
    fields: {
      id: { type: "integer", required: true },
      code: { type: "char", unique: true },
      authorId: { type: "integer" },
      views: { type: "integer" },
    },
    relations: {
      author: { type: "belongsTo", model: "author", foreignKey: "authorId" },
      comments: { type: "hasMany", model: "comment", foreignKey: "postId" },
      tags: { type: "belongsToMany", model: "tag", through: "post_tag", foreignKey: "post_id", otherKey: "tag_id" },
    },
  },
  {
    name: "comment",
    softDelete: true,
    fields: { id: { type: "integer", required: true }, postId: { type: "integer" }, likes: { type: "integer" } },
  },
  { name: "tag", softDelete: true, fields: { id: { type: "integer", required: true }, name: { type: "char" } } },
];

/**
 * Live: authors 1 (Ann), 2 (Bob); posts 1, 2 (Ann), 3 (Bob); comments 1, 2 on post 1, 3 on post 2;
 * tags 1, 2. Soft-deleted: author 3 (Cy) with post 4; post 5 (Ann); comment 4 on post 3; tag 3 on post 1.
 */
async function seed(db) {
  const gone = new Date("2024-06-01T00:00:00Z");
  const at = (d) => (db.client.config.client === "pg" ? d : d.getTime());
  await db("author").insert([{ id: 1, name: "Ann" }, { id: 2, name: "Bob" }, { id: 3, name: "Cy", deleted_at: at(gone) }]);
  await db("post").insert([
    { id: 1, code: "p1", author_id: 1, views: 10, version: 1 },
    { id: 2, code: "p2", author_id: 1, views: 20, version: 1 },
    { id: 3, code: "p3", author_id: 2, views: 30, version: 1 },
    { id: 4, code: "p4", author_id: 3, views: 40, version: 1 },
    { id: 5, code: "p5", author_id: 1, views: 50, version: 1, deleted_at: at(gone) },
  ]);
  await db("comment").insert([
    { id: 1, post_id: 1, likes: 5 },
    { id: 2, post_id: 1, likes: 1 },
    { id: 3, post_id: 2, likes: 9 },
    { id: 4, post_id: 3, likes: 7, deleted_at: at(gone) },
  ]);
  await db("tag").insert([{ id: 1, name: "a" }, { id: 2, name: "b" }, { id: 3, name: "gone", deleted_at: at(gone) }]);
  await db("post_tag").insert([{ post_id: 1, tag_id: 1 }, { post_id: 1, tag_id: 3 }, { post_id: 2, tag_id: 2 }, { post_id: 5, tag_id: 1 }]);
}

describe.each(MATRIX)("soft delete - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, MODELS);
      await seed(db);
      const h = (name) => api.handle(name);
      return fn({ post: h("post"), author: h("author"), comment: h("comment"), tag: h("tag"), db });
    });

  it("reads: find, findOne, findById, count, exists, pluck, distinct, paginate, iterate", () =>
    setup(async ({ post }) => {
      expect(ids(await post.find({}, { orderBy: "id" }))).toEqual([1, 2, 3, 4]);
      expect(await post.findById(5)).toBeNull();
      expect(await post.findOne({ code: "p5" })).toBeNull();
      expect(await post.count()).toBe(4);
      expect(await post.exists({ code: "p5" })).toBe(false);
      expect(await post.pluck("id", {}, { orderBy: "id" })).toEqual([1, 2, 3, 4]);
      expect(await post.distinct("authorId")).toEqual([1, 2, 3]); // post 5's author 1 counts via posts 1, 2 only
      expect((await post.paginate({}, { perPage: 2 })).total).toBe(4);
      const batches = [];
      for await (const batch of post.iterate({}, { batchSize: 3 })) batches.push(ids(batch));
      expect(batches).toEqual([[1, 2, 3], [4]]);
      expect(await post.sum("views")).toBe(100);
    }));

  it("withDeleted and onlyDeleted, on every read", () =>
    setup(async ({ post }) => {
      expect(ids(await post.find({}, { orderBy: "id", withDeleted: true }))).toEqual([1, 2, 3, 4, 5]);
      expect(ids(await post.find({}, { onlyDeleted: true }))).toEqual([5]);
      expect((await post.findById(5, { withDeleted: true })).code).toBe("p5");
      expect(await post.count({}, { withDeleted: true })).toBe(5);
      expect(await post.count({}, { onlyDeleted: true })).toBe(1);
      expect(await post.exists({ code: "p5" }, { withDeleted: true })).toBe(true);
      expect(await post.pluck("id", {}, { onlyDeleted: true })).toEqual([5]);
      expect((await post.paginate({}, { perPage: 2, withDeleted: true })).total).toBe(5);
      expect(await post.aggregate({}, { aggregates: { n: "count" }, onlyDeleted: true })).toEqual([{ n: 1 }]);
      await expect(post.find({}, { withDeleted: true, onlyDeleted: true })).rejects.toThrow(ValidationError);
    }));

  it("related rows: eager loads, belongsTo -> null, belongsToMany, per-parent limits", () =>
    setup(async ({ post, author }) => {
      const [p4] = await post.find({ id: 4 }, { with: ["author"] });
      expect(p4.author).toBeNull(); // Cy is soft-deleted
      expect((await post.find({ id: 4 }, { with: { author: { withDeleted: true } } }))[0].author.name).toBe("Cy");
      const [ann] = await author.find({ id: 1 }, { with: ["posts"] });
      expect(ids(ann.posts)).toEqual([1, 2]); // not post 5
      const [p1] = await post.find({ id: 1 }, { with: ["tags", "comments"] });
      expect(ids(p1.tags)).toEqual([1]); // not the deleted tag 3
      expect(ids(p1.comments)).toEqual([1, 2]);
      const [p3] = await post.find({ id: 3 }, { with: ["comments"] });
      expect(p3.comments).toEqual([]); // comment 4 is deleted
      const authors = await author.find({}, { orderBy: "id", with: { posts: { orderBy: "-views", limit: 1 } } });
      expect(authors.map((a) => ids(a.posts))).toEqual([[2], [3]]); // the window skips post 5 (50 views)
      expect(ids((await author.find({ id: 1 }, { with: { posts: { onlyDeleted: true } } }))[0].posts)).toEqual([5]);
    }));

  it("relation paths and has / has none in filters", () =>
    setup(async ({ post, author }) => {
      expect(ids(await post.find({ "author.name": "Cy" }))).toEqual([]);
      expect(ids(await post.find([["author", "has none", []]], { orderBy: "id" }))).toEqual([4]);
      expect(ids(await post.find([["comments", "has none", []]], { orderBy: "id" }))).toEqual([3, 4]); // post 3's only comment is deleted
      expect(ids(await post.find([["comments.likes", ">", 6]]))).toEqual([2]); // not post 3 (deleted comment, 7 likes)
      expect(ids(await post.find([["tags", "has", [["name", "=", "gone"]]]]))).toEqual([]);
      expect(ids(await author.find([["posts", "has", [["views", ">", 45]]]]))).toEqual([]); // post 5 is deleted
      expect(ids(await author.find({ posts: { hasNone: true } }, { orderBy: "id" }))).toEqual([]);
    }));

  it("aggregates: to-one group keys and to-many subtotals skip deleted rows", () =>
    setup(async ({ post }) => {
      expect(await post.aggregate({}, { groupBy: ["author.name"], aggregates: { n: "count" } })).toEqual([
        { author_name: "Ann", n: 2 },
        { author_name: "Bob", n: 1 },
        { author_name: null, n: 1 }, // post 4: its author is deleted
      ]);
      expect(await post.aggregate({}, { aggregates: { nComments: { count: "comments.id" }, nTags: { count: "tags.id" } } })).toEqual([{ nComments: 3, nTags: 2 }]);
    }));

  it("writes: updateMany and deleteMany touch live rows; soft: false and withDeleted reach the rest", () =>
    setup(async ({ post }) => {
      expect(await post.updateMany([["views", ">", 0]], { views: 1 })).toBe(4);
      expect((await post.findById(5, { withDeleted: true })).views).toBe(50);
      expect(await post.updateMany({ id: 5 }, { views: 2 }, { withDeleted: true })).toBe(1);

      expect(await post.deleteMany({ authorId: 1 })).toBe(2); // posts 1, 2 marked; post 5 already was
      expect(await post.count()).toBe(2);
      expect(await post.count({}, { withDeleted: true })).toBe(5);
      const p5 = await post.findById(5, { withDeleted: true });
      expect(p5.deletedAt.toISOString()).toBe("2024-06-01T00:00:00.000Z"); // keeps when it was deleted

      expect(await post.deleteMany({ authorId: 1 }, { soft: false, onlyDeleted: true })).toBe(3);
      expect(await post.count({}, { withDeleted: true })).toBe(2);
      await expect(post.deleteMany({ id: 1 }, { soft: true, withDeleted: true }).then(() => "ok")).resolves.toBe("ok");
    }));

  it("doc.delete() marks the row; { soft: false } erases it; restore() brings it back", () =>
    setup(async ({ post, tag }) => {
      const p1 = await post.findById(1);
      await p1.delete();
      expect(p1.deletedAt).toBeInstanceOf(Date);
      expect(p1.version).toBe(2); // an UPDATE: the version moves
      expect(await post.findById(1)).toBeNull();

      const again = await post.findById(1, { withDeleted: true });
      await again.restore();
      expect(again.deletedAt).toBeNull();
      expect(again.version).toBe(3);
      expect((await post.findById(1)).code).toBe("p1");

      const p2 = await post.findById(2);
      await p2.delete({ soft: false });
      expect(await post.count({ id: 2 }, { withDeleted: true })).toBe(0);

      const t1 = await tag.findById(1);
      await t1.delete({ soft: true }); // the model's own choice anyway
      expect(await tag.count()).toBe(1);
    }));

  it("a stale soft delete is refused like a stale save", () =>
    setup(async ({ post }) => {
      const mine = await post.findById(3);
      const theirs = await post.findById(3);
      theirs.views = 31;
      await theirs.save();
      await expect(mine.delete()).rejects.toThrow(StaleDocumentError);
      expect(await post.count({ id: 3 })).toBe(1);
    }));

  it("an upsert matching a soft-deleted row is refused, and writes nothing else", () =>
    setup(async ({ post }) => {
      // explicit ids: the seed wrote ids 1-5 directly, so Postgres' sequence hasn't moved past them
      const error = await post.upsertMany([{ id: 9, code: "p9", views: 1 }, { id: 10, code: "p5", views: 99 }], { conflict: ["code"] }).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.message).toMatch(/soft-deleted/);
      expect(await post.count({ code: "p9" }, { withDeleted: true })).toBe(0); // rolled back with it
      expect((await post.findById(5, { withDeleted: true })).views).toBe(50);
      expect((await post.upsert({ id: 11, code: "p1", views: 11 }, { conflict: ["code"] })).views).toBe(11); // a live one: fine
    }));

  it("findOrCreate on a key a soft-deleted row holds: the database's unique key says no", () =>
    setup(async ({ post }) => {
      await expect(post.findOrCreate({ code: "p5" })).rejects.toThrow(UniqueViolationError);
    }));
});

describe.each(eachIsolatedDialect())("default scopes - $name", ({ run }) => {
  const useGlobal = (db) => {
    __resetGlobalStateForTests();
    connect(db);
  };

  it("a mixin's dynamic scope (a tenant) applies to every path; unscoped lifts it but not soft delete", () =>
    run(async (db) => {
      useGlobal(db);
      let org = 1;
      defineMixin("tenant", { fields: { orgId: { type: "integer", required: true } }, defaultScope: () => ({ orgId: org }) });
      const Project = createModel("project", {
        mixins: ["tenant"],
        softDelete: true,
        fields: { id: { type: "integer" }, name: { type: "char" }, ownerId: { type: "integer" } },
        relations: { owner: { type: "belongsTo", model: "user", foreignKey: "ownerId" } },
      });
      const User = createModel("user", {
        mixins: ["tenant"],
        fields: { id: { type: "integer" }, name: { type: "char" } },
        relations: { projects: { type: "hasMany", model: "project", foreignKey: "ownerId" } },
      });
      await syncModels();
      await db("user").insert([{ id: 1, org_id: 1, name: "u1" }, { id: 2, org_id: 2, name: "u2" }]);
      await db("project").insert([
        { id: 1, org_id: 1, name: "a", owner_id: 1 },
        { id: 2, org_id: 2, name: "b", owner_id: 2 },
        { id: 3, org_id: 1, name: "c", owner_id: 2 }, // org 1's project, owned by org 2's user
        { id: 4, org_id: 1, name: "d", owner_id: 1, deleted_at: db.client.config.client === "pg" ? new Date() : Date.now() },
      ]);

      expect(ids(await Project.find({}, { orderBy: "id" }))).toEqual([1, 3]);
      expect(await Project.count()).toBe(2);
      expect((await Project.find({ id: 3 }, { with: ["owner"] }))[0].owner).toBeNull(); // the owner is another tenant's
      expect(ids(await Project.find({ "owner.name": "u2" }))).toEqual([]);
      expect(ids((await User.find({ id: 1 }, { with: ["projects"] }))[0].projects)).toEqual([1]);
      expect(await Project.updateMany({ name: "b" }, { name: "x" })).toBe(0); // org 2's row: out of reach
      expect(ids(await Project.find({}, { orderBy: "id", unscoped: true }))).toEqual([1, 2, 3]); // still not the deleted 4
      expect(ids(await Project.find({}, { orderBy: "id", unscoped: true, withDeleted: true }))).toEqual([1, 2, 3, 4]);

      org = 2; // the scope is read on every query
      expect(ids(await Project.find({}, { orderBy: "id" }))).toEqual([2]);
      expect(await Project.aggregate({}, { groupBy: ["owner.name"], aggregates: { n: "count" } })).toEqual([{ owner_name: "u2", n: 1 }]);
    }));

  it("a domain scope stays one condition; reports follow scopes", () =>
    run(async (db) => {
      useGlobal(db);
      const Order = createModel("order", {
        softDelete: true,
        defaultScope: ["|", ["status", "=", "paid"], ["status", "=", "sent"]],
        fields: { id: { type: "integer" }, status: { type: "char" }, total: { type: "integer" } },
      });
      const report = createReport("byStatus", { from: "order", fields: { status: true, n: { agg: "count" }, revenue: { agg: "sum", of: "total" } }, orderBy: "status" });
      await syncModels();
      await Order.createMany([{ status: "paid", total: 10 }, { status: "sent", total: 5 }, { status: "draft", total: 100 }, { status: "paid", total: 1 }]);
      await (await Order.findById(4)).delete();
      expect(ids(await Order.find([["total", ">", 2]], { orderBy: "id" }))).toEqual([1, 2]);
      expect(await report.find()).toEqual([
        { status: "paid", n: 1, revenue: 10 },
        { status: "sent", n: 1, revenue: 5 },
      ]);
    }));

  it("onlyDeleted on a model without soft delete is refused, not answered with every row", () =>
    run(async (db) => {
      useGlobal(db);
      const Plain = createModel("plain", { fields: { id: { type: "integer" } } });
      await syncModels();
      await expect(Plain.find({}, { onlyDeleted: true })).rejects.toThrow(/no soft delete/);
      await expect(Plain.deleteMany({ id: 1 }, { soft: true })).rejects.toThrow(/no soft delete/);
      const row = await Plain.create({});
      await expect(row.delete({ soft: true })).rejects.toThrow(/no soft delete/);
      await expect(row.restore()).rejects.toThrow(/no soft delete/);
    }));

  it("hooks see ctx.soft; a rolled-back soft delete puts the document back", () =>
    run(async (db) => {
      useGlobal(db);
      const seen = [];
      const Note = createModel("note", {
        softDelete: true,
        fields: { id: { type: "integer" }, body: { type: "char" } },
        hooks: { beforeDelete: (doc, ctx) => seen.push(ctx.soft) },
      });
      await syncModels();
      const note = await Note.create({ body: "a" });
      await expect(
        transaction(async () => {
          await note.delete();
          expect(note.deletedAt).toBeInstanceOf(Date);
          throw new Error("undo");
        })
      ).rejects.toThrow("undo");
      expect(note.deletedAt).toBeNull();
      expect(await Note.count()).toBe(1);
      await note.delete({ soft: false });
      expect(seen).toEqual([true, false]);
    }));
});
