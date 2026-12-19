import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { makeApi } from "../helpers/select-fixture.js";
import { Command } from "../../src/index.js";
import { defineRelation } from "../../src/relations/define-relation.js";

/**
 * 0.4.0 stage 6: polymorphic relations. One attachment table serves several owner models; each row
 * names its owner model in `resModel` and its owner row in `resId`. The checks: a row only ever
 * reaches its own owner (never a same-id row of another model), on every path - eager loads both
 * ways, filters, has, aggregates, Command writes and onDelete.
 */
const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  ["client", "global"].map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, run: dialect.run }))
);
const names = (rows) => rows.map((r) => r.name);
const owned = (typeField = "resModel") => ({ type: "hasMany", model: "attachment", foreignKey: "resId", polymorphic: { typeField } });

const MODELS = [
  {
    name: "attachment",
    fields: { id: { type: "integer", required: true }, resModel: { type: "char" }, resId: { type: "integer" }, name: { type: "char" } },
    relations: {
      record: { type: "belongsTo", polymorphic: { typeField: "resModel", models: ["invoice"] }, foreignKey: "resId", onDelete: "cascade" },
    },
  },
  { name: "post", softDelete: true, fields: { id: { type: "integer", required: true }, title: { type: "char" } }, relations: { attachments: owned() } },
  { name: "task", fields: { id: { type: "integer", required: true }, title: { type: "char" } }, relations: { attachments: owned() } },
  // Declares no owner side: its attachments follow its deletes only because the belongsTo lists it.
  { name: "invoice", fields: { id: { type: "integer", required: true }, title: { type: "char" } } },
  // Neither: deleting one leaves attachments that happen to point at its ids alone.
  { name: "other", fields: { id: { type: "integer", required: true } } },
];

/** Posts 1, 2; task 1; invoice 1; other 1. Every id is 1 somewhere, so a missing type check shows. */
async function seed(db) {
  await db("post").insert([{ id: 1, title: "p1" }, { id: 2, title: "p2" }]);
  await db("task").insert([{ id: 1, title: "t1" }]);
  await db("invoice").insert([{ id: 1, title: "i1" }]);
  await db("other").insert([{ id: 1 }]);
  await db("attachment").insert([
    { id: 1, res_model: "post", res_id: 1, name: "a" },
    { id: 2, res_model: "task", res_id: 1, name: "b" },
    { id: 3, res_model: "post", res_id: 2, name: "c" },
    { id: 4, res_model: "invoice", res_id: 1, name: "d" },
    { id: 5, res_model: null, res_id: null, name: "e" },
    { id: 6, res_model: "other", res_id: 1, name: "f" },
  ]);
}

describe.each(MATRIX)("polymorphic relations - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, MODELS);
      await seed(db);
      const h = (name) => api.handle(name);
      return fn({ attachment: h("attachment"), post: h("post"), task: h("task"), invoice: h("invoice"), other: h("other"), db });
    });

  it("loads the owner each row names, one query per model, null when there is none", () =>
    setup(async ({ attachment }) => {
      const rows = await attachment.find({}, { with: ["record"], orderBy: "id" });
      expect(rows.map((r) => r.record?.title ?? null)).toEqual(["p1", "t1", "p2", "i1", null, null]);
    }));

  it("a row whose type names no registered model is an error, not a silent null", () =>
    setup(async ({ attachment, db }) => {
      await db("attachment").insert({ id: 9, res_model: "ghost", res_id: 1, name: "g" });
      await expect(attachment.find({ id: 9 }, { with: ["record"] })).rejects.toThrow(/"ghost", which is not a registered model/);
    }));

  it("the owner's own scope applies: a soft-deleted post reads as null", () =>
    setup(async ({ attachment, post }) => {
      await (await post.findById(2)).delete();
      expect((await attachment.findOne({ name: "c" }, { with: ["record"] })).record).toBeNull();
    }));

  it("owner side: only the rows whose type names the owner", () =>
    setup(async ({ post, task }) => {
      const posts = await post.find({}, { with: { attachments: { orderBy: "id" } }, orderBy: "id" });
      expect(posts.map((p) => names(p.attachments))).toEqual([["a"], ["c"]]);
      expect(names((await task.findById(1, { with: ["attachments"] })).attachments)).toEqual(["b"]);
      const filtered = await post.find({}, { with: { attachments: { where: { name: "c" } } }, orderBy: "id" });
      expect(filtered.map((p) => names(p.attachments))).toEqual([[], ["c"]]);
    }));

  it("options that name fields are refused on the polymorphic side", () =>
    setup(async ({ attachment }) => {
      await expect(attachment.find({}, { with: { record: { select: ["title"] } } })).rejects.toThrow(/polymorphic/);
      await expect(attachment.find({}, { with: { record: { with: ["attachments"] } } })).rejects.toThrow(/polymorphic/);
      // Scope keys are fine: they apply to whichever model each row names.
      const rows = await attachment.find({ name: "a" }, { with: { record: { withDeleted: true } } });
      expect(rows[0].record.title).toBe("p1");
    }));

  it("filters and has from the owner side check the type; through the child side is refused", () =>
    setup(async ({ post, task, attachment }) => {
      expect(await post.count([["attachments.name", "=", "b"]])).toBe(0); // b is task 1's, not post 1's
      expect(await task.count([["attachments.name", "=", "b"]])).toBe(1);
      expect(await post.count([["attachments", "has", [["name", "=", "a"]]]])).toBe(1);
      expect(await task.count([["attachments", "has none", []]])).toBe(0);
      expect(await post.count({ "attachments.name": "c" })).toBe(1);
      await expect(attachment.find([["record.title", "=", "p1"]])).rejects.toThrow(/polymorphic/);
      await expect(attachment.find([["record", "has", []]])).rejects.toThrow(/polymorphic/);
    }));

  it("aggregates over the owner side count its own rows only", () =>
    setup(async ({ post, task, attachment }) => {
      expect(await post.aggregate({}, { aggregates: { n: { count: "attachments.id" } } })).toEqual([{ n: 2 }]);
      expect(await task.aggregate({}, { aggregates: { n: { count: "attachments.id" } } })).toEqual([{ n: 1 }]);
      await expect(attachment.aggregate({}, { groupBy: ["record.title"] })).rejects.toThrow(/polymorphic/);
      const byType = await attachment.aggregate({ resModel: { ne: null } }, { groupBy: ["resModel"], aggregates: { n: { count: "id" } }, orderBy: "resModel" });
      expect(byType).toEqual([{ resModel: "invoice", n: 1 }, { resModel: "other", n: 1 }, { resModel: "post", n: 2 }, { resModel: "task", n: 1 }]);
    }));

  it("Command.create and Command.link set the type as well as the key", () =>
    setup(async ({ post, task, attachment }) => {
      await post.create({ id: 3, title: "p3", attachments: [Command.create({ id: 10, name: "new" }), Command.link(2)] });
      const moved = await attachment.find({ id: { in: [2, 10] } }, { orderBy: "id" });
      expect(moved.map((a) => [a.resModel, a.resId])).toEqual([["post", 3], ["post", 3]]);
      expect((await task.findById(1, { with: ["attachments"] })).attachments).toEqual([]);
      await expect(post.create({ id: 4, attachments: [Command.create({ id: 11, resModel: "task" })] })).rejects.toThrow(/Omit it/);
    }));

  it("onDelete reaches the owner's rows only - declared owners and listed models, no others", () =>
    setup(async ({ post, invoice, other, attachment }) => {
      await post.deleteMany({ id: 1 }, { soft: false });
      expect(names(await attachment.find({}, { orderBy: "id" }))).toEqual(["b", "c", "d", "e", "f"]); // task 1's "b" stays
      await invoice.deleteMany({ id: 1 });
      expect(names(await attachment.find({}, { orderBy: "id" }))).toEqual(["b", "c", "e", "f"]);
      await other.deleteMany({ id: 1 }); // not an owner kiri knows of
      expect(names(await attachment.find({}, { orderBy: "id" }))).toEqual(["b", "c", "e", "f"]);
    }));
});

describe("polymorphic definitions", () => {
  const bt = (extra) => defineRelation({ type: "belongsTo", foreignKey: "resId", polymorphic: { typeField: "resModel" }, ...extra });
  it("a polymorphic belongsTo takes no model and no database constraint", () => {
    expect(bt().constraint).toBe(false);
    expect(() => bt({ model: "post" })).toThrow();
    expect(() => bt({ constraint: true })).toThrow();
  });
  it("checks the shape of polymorphic and refuses it on belongsToMany", () => {
    expect(() => bt({ polymorphic: {} })).toThrow(/typeField/);
    expect(() => bt({ polymorphic: { typeField: "resModel", models: "post" } })).toThrow(/models/);
    expect(bt({ polymorphic: { typeField: "resModel", models: ["post"] } }).polymorphic.models).toEqual(["post"]);
    expect(() =>
      defineRelation({ type: "belongsToMany", model: "tag", through: "x", foreignKey: "a", otherKey: "b", polymorphic: { typeField: "t" } })
    ).toThrow();
  });
});
