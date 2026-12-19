import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { captureQueries } from "../helpers/sql-capture.js";
import { makeApi, SURFACES, seed, insertRows } from "../helpers/select-fixture.js";
import { ValidationError } from "../../src/crud/errors.js";

/**
 * 0.4.0 stage 2: one NULL order on both databases, the new operators (between, not like / not ilike,
 * has / has none, JSON paths, contains), operators in object filters, and cursor pagination. Every
 * expectation is the same on SQLite and Postgres - that is the point.
 */
const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  SURFACES.map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, dialect: dialect.name, run: dialect.run }))
);
const idsOf = (rows) => rows.map((r) => r.id);

describe.each(MATRIX)("queries - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db);
      await seed(db);
      // Extra rows for NULLs and JSON: post 5 has no views and no status, post 6 has JSON of other types.
      await insertRows(db, "post", [
        { id: 5, title: "p5", views: null, status: null, meta: JSON.stringify({ n: "abc", tags: ["x"], ok: false, deep: { city: "Nairobi" } }) },
        { id: 6, title: "P6", views: 7, status: "draft", meta: JSON.stringify({ n: 3.5, tags: [1, 2], ok: true, empty: null }) },
      ]);
      await db("post").where("id", 1).update({ meta: JSON.stringify({ n: 10, tags: ["a", "b"], ok: true, deep: { city: "Mombasa" } }) });
      return fn({ post: api.handle("post"), author: api.handle("author"), api, db });
    });
  const find = (handle, filter, options = {}) => handle.find(filter, { orderBy: "id", ...options });

  describe("NULL order: last ascending, first descending, on both databases", () => {
    it("find, pluck and paginate agree", () =>
      setup(async ({ post }) => {
        expect(idsOf(await post.find({}, { orderBy: "views" }))).toEqual([4, 3, 6, 1, 2, 5]);
        expect(idsOf(await post.find({}, { orderBy: "-views" }))).toEqual([5, 2, 1, 6, 3, 4]);
        expect(await post.pluck("status", {}, { orderBy: ["status", "id"] })).toEqual(["draft", "draft", "draft", "published", "published", null]);
        expect(idsOf(await post.find({}, { orderBy: [["views", "asc", "first"]] }))).toEqual([5, 4, 3, 6, 1, 2]);
        expect(idsOf((await post.paginate({}, { orderBy: "-views", perPage: 2, page: 1 })).items)).toEqual([5, 2]);
      }));

    it("eager-loaded relations with a per-parent limit agree too", () =>
      setup(async ({ post, db }) => {
        await insertRows(db, "comment", [{ id: 4, postId: 1, userId: 1, body: "c4", likes: null }]);
        const [p1, p2] = await post.find({ id: { in: [1, 2] } }, { orderBy: "id", with: { comments: { orderBy: "likes", limit: 2 } } });
        expect(idsOf(p1.comments)).toEqual([2, 1]); // likes 1, 3 - the NULL sorts last
        expect(idsOf(p2.comments)).toEqual([3]);
        const [q1] = await post.find({ id: 1 }, { with: { comments: { orderBy: "-likes", limit: 1 } } });
        expect(idsOf(q1.comments)).toEqual([4]); // descending: the NULL first
      }));
  });

  describe("between, not like, not ilike", () => {
    it("between includes both ends; the negations leave NULLs out, as SQL does", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, [["views", "between", [5, 10]]]))).toEqual([1, 3, 6]);
        expect(idsOf(await find(post, [["title", "not like", "P%"]]))).toEqual([5]);
        expect(idsOf(await find(post, [["title", "not ilike", "p_"]]))).toEqual([]);
        expect(idsOf(await find(post, [["status", "not like", "pub%"]]))).toEqual([3, 4, 6]); // post 5's NULL status: neither
        await expect(find(post, [["views", "between", [1]]])).rejects.toThrow(/between/);
        await expect(find(post, [["views", "between", [1, null]]])).rejects.toThrow(/between/);
      }));
  });

  describe("has / has none", () => {
    it("matches on whether related rows (meeting the conditions) exist, for every relation type", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, [["comments", "has", []]]))).toEqual([1, 2]);
        expect(idsOf(await find(post, [["comments", "has", [["likes", ">", 2]]]]))).toEqual([1]);
        expect(idsOf(await find(post, [["comments", "has none", []]]))).toEqual([3, 4, 5, 6]);
        expect(idsOf(await find(post, [["tags", "has", [["name", "=", "code"]]]]))).toEqual([1, 2]);
        expect(idsOf(await find(post, [["tags", "has none", []]]))).toEqual([4, 5, 6]);
        expect(idsOf(await find(post, [["author", "has", [["lastName", "=", "Turing"]]]]))).toEqual([3]);
        expect(idsOf(await find(post, [["author", "has none", []]]))).toEqual([4, 5, 6]);
        expect(idsOf(await find(post, [["pinned", "has", []]]))).toEqual([1, 2]);
        // nested, and through a path
        expect(idsOf(await find(post, [["comments", "has", [["user", "has", [["firstName", "=", "Alan"]]]]]]))).toEqual([1, 2]);
        expect(idsOf(await find(post, [["comments.user", "has", [["firstName", "=", "Ada"]]]]))).toEqual([1]);
        expect(idsOf(await find(post, ["|", ["comments", "has none", []], ["views", ">", 15]]))).toEqual([2, 3, 4, 5, 6]);
      }));

    it("refuses has on a field and a value that isn't a domain", () =>
      setup(async ({ post }) => {
        await expect(find(post, [["views", "has", []]])).rejects.toThrow(/relation/);
        await expect(find(post, [["comments", "has", "x"]])).rejects.toThrow(/domain/);
      }));
  });

  describe("JSON paths", () => {
    it("compare inside JSON, only against values of the same JSON type", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, [["meta.n", "=", 10]]))).toEqual([1]);
        expect(idsOf(await find(post, [["meta.n", ">", 3]]))).toEqual([1, 6]); // not the string "abc"
        expect(idsOf(await find(post, [["meta.n", "=", "abc"]]))).toEqual([5]);
        expect(idsOf(await find(post, [["meta.n", "!=", 10]]))).toEqual([5, 6]); // any other value that is there
        expect(idsOf(await find(post, [["meta.n", "between", [3, 10]]]))).toEqual([1, 6]);
        expect(idsOf(await find(post, [["meta.n", "in", [10, "abc"]]]))).toEqual([1, 5]);
        expect(idsOf(await find(post, [["meta.n", "not in", [10]]]))).toEqual([5, 6]);
        expect(idsOf(await find(post, [["meta.deep.city", "=", "Nairobi"]]))).toEqual([5]);
        expect(idsOf(await find(post, [["meta.deep.city", "ilike", "m%"]]))).toEqual([1]);
        expect(idsOf(await find(post, [["meta.ok", "=", true]]))).toEqual([1, 6]);
        expect(idsOf(await find(post, [["meta.ok", "=", false]]))).toEqual([5]);
        expect(idsOf(await find(post, [["meta.tags.0", "=", "a"]]))).toEqual([1]);
      }));

    it("null means a missing key or a JSON null", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, [["meta.empty", "=", null]]))).toEqual([1, 2, 3, 4, 5, 6]);
        expect(idsOf(await find(post, [["meta.deep", "!=", null]]))).toEqual([1, 5]);
        expect(idsOf(await find(post, [["meta.deep.city", "=", null]]))).toEqual([2, 3, 4, 6]);
      }));

    it("contains: an array holding the value", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, [["meta.tags", "contains", "b"]]))).toEqual([1]);
        expect(idsOf(await find(post, [["meta.tags", "contains", 2]]))).toEqual([6]);
        expect(idsOf(await find(post, [["meta.tags", "contains", "2"]]))).toEqual([]); // a string isn't the number
        await expect(find(post, [["title", "contains", "x"]])).rejects.toThrow(/JSON/);
      }));

    it("refuses what has no JSON meaning", () =>
      setup(async ({ post }) => {
        await expect(find(post, [["meta.n", ">", true]])).rejects.toThrow(/number or a string/);
        await expect(find(post, [["meta.n", "=", new Date()]])).rejects.toThrow(/no dates/);
        await expect(find(post, [["title.x", "=", 1]])).rejects.toThrow(/only a relation or a JSON field/);
      }));
  });

  describe("operators in object filters", () => {
    it("compile to the same domain, everywhere a filter goes", () =>
      setup(async ({ post }) => {
        expect(idsOf(await find(post, { views: { gte: 5, lt: 20 } }))).toEqual([1, 3, 6]);
        expect(idsOf(await find(post, { status: { in: ["published"] }, title: { like: "P%" } }))).toEqual([1, 2]);
        expect(idsOf(await find(post, { "author.lastName": "Turing" }))).toEqual([3]);
        expect(idsOf(await find(post, { "meta.n": { gt: 3 } }))).toEqual([1, 6]);
        expect(idsOf(await find(post, { comments: { has: { likes: { gt: 2 } } } }))).toEqual([1]);
        expect(idsOf(await find(post, { comments: { hasNone: true } }))).toEqual([3, 4, 5, 6]);
        expect(await post.count({ views: { gt: 5 } })).toBe(3);
        expect(await post.exists({ views: { gt: 100 } })).toBe(false);
        expect(await post.pluck("id", { views: { lt: 6 } }, { orderBy: "id" })).toEqual([3, 4]);
        expect(await post.aggregate({ views: { gt: 5 } }, { aggregates: { n: "count" } })).toEqual([{ n: 3 }]);
        const [p1] = await post.find({ id: 1 }, { with: { comments: { where: { likes: { gte: 2 } } } } });
        expect(idsOf(p1.comments)).toEqual([1]);
        if (surface !== "repository") {
          expect(await post.updateMany({ views: { between: [5, 7] } }, { status: "x" })).toBe(2);
          expect(await post.pluck("id", { status: "x" }, { orderBy: "id" })).toEqual([3, 6]);
        }
      }));

    it("leave values meaning what they did: JSON values, mixed keys refused", () =>
      setup(async ({ post, db }) => {
        await db("post").where("id", 2).update({ meta: JSON.stringify({ gt: 5 }) });
        expect(idsOf(await find(post, { meta: { gt: 5 } }))).toEqual([2]); // the JSON value itself
        await expect(find(post, { views: { gt: 1, gtt: 2 } })).rejects.toThrow(/unknown filter operator/);
      }));
  });

  describe("cursor pagination", () => {
    const walk = async (post, filter, options) => {
      const seen = [];
      let page = await post.paginate(filter, options);
      seen.push(idsOf(page.items));
      while (page.nextCursor) {
        page = await post.paginate(filter, { ...options, after: page.nextCursor });
        seen.push(idsOf(page.items));
      }
      return seen;
    };

    it("pages through exactly find()'s order, for any order, NULLs included", () =>
      setup(async ({ post }) => {
        for (const orderBy of [undefined, "views", "-views", ["status", "-views"], [["views", "asc", "first"]], "title"]) {
          const all = idsOf(await post.find({}, { orderBy: orderBy ?? "id" }));
          const pages = await walk(post, {}, { orderBy, perPage: 2, after: null });
          expect(pages.flat()).toEqual(all);
          expect(pages.every((p) => p.length <= 2)).toBe(true);
        }
        expect((await walk(post, { status: "draft" }, { orderBy: "-views", perPage: 1 })).flat()).toEqual([6, 3, 4]);
      }));

    it("starts from an ordinary page; carries no total; refuses a foreign cursor", () =>
      setup(async ({ post }) => {
        const first = await post.paginate({}, { orderBy: "-views", perPage: 2 });
        expect(first.total).toBe(6);
        const next = await post.paginate({}, { orderBy: "-views", perPage: 2, after: first.nextCursor });
        expect(Object.keys(next).sort()).toEqual(["hasNext", "items", "nextCursor", "perPage"]);
        expect(idsOf(next.items)).toEqual([1, 6]);
        await expect(post.paginate({}, { orderBy: "views", perPage: 2, after: first.nextCursor })).rejects.toThrow(/another orderBy/);
        await expect(post.paginate({}, { perPage: 2, after: "nope" })).rejects.toThrow(ValidationError);
        await expect(post.paginate({}, { perPage: 2, after: null, page: 2 })).rejects.toThrow(/page/);
      }));

    it("one query per page, no OFFSET; rows changing behind the cursor shift nothing", () =>
      setup(async ({ post, db }) => {
        const first = await post.paginate({}, { orderBy: "views", perPage: 3, after: null });
        expect(idsOf(first.items)).toEqual([4, 3, 6]);
        await db("post").where("id", 6).delete(); // the cursor's own row
        await insertRows(db, "post", [{ id: 7, title: "early", views: 1 }]); // sorts before the cursor
        const { queries, result } = await captureQueries(db, () => post.paginate({}, { orderBy: "views", perPage: 3, after: first.nextCursor }));
        expect(idsOf(result.items)).toEqual([1, 2, 5]);
        expect(queries.filter((q) => /^\s*select/i.test(q.sql))).toHaveLength(1);
        expect(queries[0].sql).not.toMatch(/offset/i);
      }));
  });
});

describe.each(eachIsolatedDialect())("has none with a NULL foreign key - $name", ({ run }) => {
  it("still finds the parents without children (NOT IN would match nothing here)", () =>
    run(async (db) => {
      const api = await makeApi("global", db, [
        { name: "team", fields: { id: { type: "integer", required: true }, name: { type: "char" } }, relations: { members: { type: "hasMany", model: "member", foreignKey: "teamId" } } },
        { name: "member", fields: { id: { type: "integer", required: true }, teamId: { type: "integer" } } },
      ]);
      const team = api.handle("team");
      await db("team").insert([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
      await db("member").insert([{ id: 1, team_id: 1 }, { id: 2, team_id: null }]);
      expect(idsOf(await team.find([["members", "has none", []]], { orderBy: "id" }))).toEqual([2]);
      expect(idsOf(await team.find({ members: { hasNone: true } }, { orderBy: "id" }))).toEqual([2]);
    }));
});

describe.each(eachIsolatedDialect())("negated relation paths with a NULL foreign key - $name", ({ run }) => {
  it("[\"!\", [\"members.age\", \">\", 40]] keeps the teams without such a member (was: none)", () =>
    run(async (db) => {
      const api = await makeApi("global", db, [
        { name: "team", fields: { id: { type: "integer", required: true } }, relations: { members: { type: "hasMany", model: "member", foreignKey: "teamId" } } },
        { name: "member", fields: { id: { type: "integer", required: true }, teamId: { type: "integer" }, age: { type: "integer" } } },
      ]);
      await db("team").insert([{ id: 1 }, { id: 2 }]);
      await db("member").insert([{ id: 1, team_id: 1, age: 50 }, { id: 2, team_id: null, age: 60 }]);
      const team = api.handle("team");
      expect(idsOf(await team.find(["!", ["members.age", ">", 40]], { orderBy: "id" }))).toEqual([2]);
      expect(idsOf(await team.find([["members.age", ">", 40]], { orderBy: "id" }))).toEqual([1]);
    }));
});
