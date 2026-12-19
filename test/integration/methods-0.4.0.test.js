import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { captureQueries } from "../helpers/sql-capture.js";
import { makeApi, SURFACES, seed, insertRows } from "../helpers/select-fixture.js";
import { ValidationError } from "../../src/crud/errors.js";
import { UniqueViolationError } from "../../src/crud/database-errors.js";
import { Value } from "../../src/crud/value.js";
import { ModelRegistry } from "../../src/models/registry.js";
import { HookRegistry } from "../../src/uow/hooks.js";
import { OrmClient } from "../../src/client/orm-client.js";
import { sync } from "../../src/schema/sync.js";
import { connect, createModel, syncModels, transaction, __resetGlobalStateForTests } from "../../src/global/index.js";

/** 0.4.0 stage 1: findById, exists, pluck, distinct, findOrCreate, update(id, data), iterate(). */

const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  SURFACES.map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, dialect: dialect.name, run: dialect.run }))
);
const selects = (queries) => queries.filter(({ sql }) => /^\s*select/i.test(sql));

describe.each(MATRIX)("read methods - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db);
      await seed(db);
      return fn({ post: api.handle("post"), author: api.handle("author"), api, db });
    });

  describe("findById", () => {
    it("finds by the primary key, or returns null", () =>
      setup(async ({ post }) => {
        expect((await post.findById(2)).title).toBe("P2");
        expect(await post.findById(99)).toBeNull();
        const narrow = await post.findById(1, { select: ["title"], with: ["author"] });
        expect(narrow.title).toBe("P1");
        expect(narrow.author.firstName).toBe("Ada");
      }));

    it("refuses a missing id or a filter object instead of matching another row", () =>
      setup(async ({ post }) => {
        await expect(post.findById(undefined)).rejects.toThrow(TypeError);
        await expect(post.findById(null)).rejects.toThrow(/needs an id/);
        await expect(post.findById({ id: 1 })).rejects.toThrow(/not a filter object/);
      }));
  });

  describe("exists", () => {
    it("answers with one small query: one column, at most one row", () =>
      setup(async ({ post, db }) => {
        const { queries, result } = await captureQueries(db, () => post.exists({ status: "draft" }));
        expect(result).toBe(true);
        expect(selects(queries)).toHaveLength(1);
        expect(queries[0].sql).toMatch(/limit/i);
        expect(queries[0].sql).not.toMatch(/"title"|`title`/);
        expect(await post.exists([["views", ">", 1000]])).toBe(false);
        expect(await post.exists()).toBe(true);
      }));
  });

  describe("pluck", () => {
    it("returns one field per matching row, cast like find()", () =>
      setup(async ({ post, author }) => {
        expect(await post.pluck("title", { status: "published" }, { orderBy: "title" })).toEqual(["P1", "P2"]);
        expect(await post.pluck("views", {}, { orderBy: "-views", limit: 2 })).toEqual([20, 10]);
        const [publishedAt] = await post.pluck("publishedAt", { id: 1 });
        expect(publishedAt).toEqual(new Date("2024-01-02T03:04:05Z"));
        expect(await post.pluck("meta", { id: 1 })).toEqual([{ a: 1 }]);
        expect(await author.pluck("fullName", {}, { orderBy: "id" })).toEqual(["Ada Lovelace", "Alan Turing"]);
        expect(await post.pluck("title", { status: "nope" })).toEqual([]);
      }));

    it("refuses an unknown field instead of returning undefineds", () =>
      setup(async ({ post }) => {
        await expect(post.pluck("titel")).rejects.toThrow(ValidationError);
        await expect(post.pluck()).rejects.toThrow(TypeError);
      }));
  });

  describe("distinct", () => {
    it("returns each value once, sorted, null included once", () =>
      setup(async ({ post }) => {
        expect(await post.distinct("status")).toEqual(["draft", "published"]);
        expect(await post.distinct("status", {}, { orderBy: "-status" })).toEqual(["published", "draft"]);
        expect(await post.distinct("status", { authorId: 1 })).toEqual(["published"]);
        const authors = await post.distinct("authorId");
        expect(authors).toHaveLength(3);
        expect(authors).toEqual(expect.arrayContaining([1, 2, null]));
      }));

    it("reaches through a to-one relation, and refuses json", () =>
      setup(async ({ post }) => {
        expect(await post.distinct("author.lastName")).toEqual(["Lovelace", "Turing", null]);
        await expect(post.distinct("meta")).rejects.toThrow(/can't be grouped/);
      }));
  });

  describe("iterate", () => {
    const collect = async (iterator, pick = (r) => r.id) => {
      const batches = [];
      for await (const batch of iterator) batches.push(batch.map(pick));
      return batches;
    };

    it("reads every matching row once, in primary-key order, batch by batch", () =>
      setup(async ({ post, db }) => {
        expect(await collect(post.iterate({}, { batchSize: 3 }))).toEqual([[1, 2, 3], [4]]);
        expect(await collect(post.iterate({ status: "draft" }, { batchSize: 1 }))).toEqual([[3], [4]]);
        expect(await collect(post.iterate([["views", ">=", 5]], { batchSize: 2 }))).toEqual([[1, 2], [3]]);
        expect(await collect(post.iterate(["|", ["id", "=", 4], ["id", "=", 1]], { batchSize: 1 }))).toEqual([[1], [4]]);
        expect(await collect(post.iterate({}, { batchSize: 3, limit: 4 }))).toEqual([[1, 2, 3], [4]]);
        expect(await collect(post.iterate({}, { batchSize: 3, limit: 2 }))).toEqual([[1, 2]]);
        expect(await collect(post.iterate({ status: "nope" }))).toEqual([]);

        // Each batch is one query, keyed on the last id seen - no OFFSET.
        const { queries } = await captureQueries(db, () => collect(post.iterate({}, { batchSize: 2 })));
        expect(selects(queries)).toHaveLength(3); // [1,2], [3,4], then an empty one ends it
        expect(queries.map((q) => q.sql).join(" ")).not.toMatch(/offset/i);
      }));

    it("keeps the primary key when select leaves it out, and passes `with` on", () =>
      setup(async ({ post }) => {
        const batches = await collect(post.iterate({}, { batchSize: 2, select: ["title"], with: ["author"] }), (r) => [r.id, r.title, r.author?.lastName ?? null]);
        expect(batches).toEqual([[[1, "P1", "Lovelace"], [2, "P2", "Lovelace"]], [[3, "P3", "Turing"], [4, "P4", null]]]);
      }));

    it("doesn't repeat or skip rows when rows are added or removed between batches", () =>
      setup(async ({ post, db }) => {
        const seen = [];
        for await (const batch of post.iterate({}, { batchSize: 2 })) {
          seen.push(...batch.map((r) => r.id));
          if (seen.length === 2) {
            await db("post").where("id", 1).delete(); // behind us: must not shift anything
            await insertRows(db, "post", [{ id: 10, title: "P10" }]); // ahead of us: read in its turn
          }
        }
        expect(seen).toEqual([1, 2, 3, 4, 10]);
      }));

    it("refuses orderBy, offset and a bad batch size", () =>
      setup(async ({ post }) => {
        await expect(collect(post.iterate({}, { orderBy: "title" }))).rejects.toThrow(/primary-key order/);
        await expect(collect(post.iterate({}, { offset: 1 }))).rejects.toThrow(ValidationError);
        await expect(collect(post.iterate({}, { batchSize: 0 }))).rejects.toThrow(/batchSize/);
      }));
  });
});

const MEMBER_MODELS = [
  {
    name: "member",
    fields: {
      id: { type: "integer", required: true },
      orgId: { type: "integer", required: true },
      email: { type: "char", required: true },
      handle: { type: "char", unique: true },
      name: { type: "char" },
      visits: { type: "integer", default: 0 },
    },
    constraints: { unique: [["orgId", "email"]] },
    relations: { org: { type: "belongsTo", model: "org", foreignKey: "orgId", constraint: false } },
  },
  { name: "org", fields: { id: { type: "integer", required: true }, name: { type: "char" } } },
];

const WRITE_MATRIX = MATRIX.filter((m) => m.surface !== "repository");

describe.each(WRITE_MATRIX)("findOrCreate and update(id) - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, MEMBER_MODELS);
      return fn({ member: api.handle("member"), db });
    });

  describe("findOrCreate", () => {
    it("creates once, then finds what it created", () =>
      setup(async ({ member, db }) => {
        const first = await member.findOrCreate({ orgId: 1, email: "a@x" }, { name: "Ann" });
        expect(first.created).toBe(true);
        expect(first.document.name).toBe("Ann");
        expect(first.document.id).toEqual(expect.any(Number));

        const { queries, result: second } = await captureQueries(db, () => member.findOrCreate({ orgId: 1, email: "a@x" }, { name: "Other" }));
        expect(second.created).toBe(false);
        expect(second.document.id).toBe(first.document.id);
        expect(second.document.name).toBe("Ann"); // defaults only apply when creating
        expect(queries).toHaveLength(1); // found: one read, nothing written

        expect((await member.findOrCreate({ handle: "ann" }, { orgId: 1, email: "b@x" })).created).toBe(true);
        expect(await member.count()).toBe(2);
      }));

    it("returns the document as save()-able", () =>
      setup(async ({ member }) => {
        const { document } = await member.findOrCreate({ handle: "h" }, { orgId: 1, email: "h@x" });
        document.name = "Hal";
        await document.save();
        expect((await member.findById(document.id)).name).toBe("Hal");
      }));

    it("needs a unique key with values in the lookup, so two calls can't both create", () =>
      setup(async ({ member }) => {
        await expect(member.findOrCreate({ orgId: 1 }, { email: "a@x" })).rejects.toThrow(/unique key/);
        await expect(member.findOrCreate({ email: "a@x" })).rejects.toThrow(/unique key/); // half of (orgId, email)
        await expect(member.findOrCreate({ handle: null }, { orgId: 1, email: "a@x" })).rejects.toThrow(/unique key/); // NULLs never clash
        await expect(member.findOrCreate({ orgId: 1, email: "a@x" }, { email: "b@x" })).rejects.toThrow(/in both/);
        await expect(member.findOrCreate([["handle", "=", "x"]])).rejects.toThrow(/not a domain/);
        await expect(member.findOrCreate({ handel: "x" })).rejects.toThrow(/unknown field/);
        expect(await member.count()).toBe(0);
      }));

    it("lets a clash on another unique field through as the error it is", () =>
      setup(async ({ member }) => {
        await member.findOrCreate({ handle: "taken" }, { orgId: 1, email: "a@x" });
        // Not found by (orgId, email) = (2, b@x); creating it clashes on `handle`, and the lookup
        // still finds nothing - so the error is the answer, not a wrong document.
        await expect(member.findOrCreate({ orgId: 2, email: "b@x" }, { handle: "taken" })).rejects.toThrow(UniqueViolationError);
      }));
  });

  describe("update(id, data)", () => {
    it("loads, sets and saves only the changed fields; returns the document", () =>
      setup(async ({ member, db }) => {
        const { document } = await member.findOrCreate({ handle: "u" }, { orgId: 1, email: "u@x", name: "Una", visits: 3 });
        const { queries, result } = await captureQueries(db, () => member.update(document.id, { name: "Uma", visits: 3 }));
        expect(result.name).toBe("Uma");
        const updates = queries.filter((q) => /^\s*update/i.test(q.sql));
        expect(updates).toHaveLength(1);
        expect(updates[0].sql).toMatch(/"name"|`name`/);
        expect(updates[0].sql).not.toMatch(/"visits"|`visits`/); // unchanged: not written
        expect((await member.findById(document.id)).name).toBe("Uma");
        expect(await member.update(999, { name: "x" })).toBeNull();
      }));

    it("validates like save(), and refuses what a document can't hold", () =>
      setup(async ({ member }) => {
        const { document } = await member.findOrCreate({ handle: "v" }, { orgId: 1, email: "v@x" });
        await expect(member.update(document.id, { email: null })).rejects.toThrow(ValidationError);
        await expect(member.update(document.id, { nmae: "x" })).rejects.toThrow(/unknown field/);
        await expect(member.update(document.id, { id: 5 })).rejects.toThrow(/primary key/);
        await expect(member.update(document.id, { org: 1 })).rejects.toThrow(/relations/);
        await expect(member.update(document.id, { visits: Value.increment(1) })).rejects.toThrow(/updateMany/);
        await expect(member.update(document.id, {})).rejects.toThrow(/at least one field/);
        await expect(member.update(undefined, { name: "x" })).rejects.toThrow(/needs an id/);
        expect((await member.findById(document.id)).email).toBe("v@x");
      }));
  });
});

describe.each(eachIsolatedDialect())("findOrCreate and update(id) run hooks - $name", ({ run }) => {
  it("create hooks run when findOrCreate creates; save hooks run on update(id)", () =>
    run(async (db) => {
      __resetGlobalStateForTests();
      connect(db);
      const events = [];
      const Member = createModel("member", {
        fields: { id: { type: "integer" }, handle: { type: "char", unique: true }, name: { type: "char" } },
        hooks: {
          beforeCreate: (data) => {
            events.push("beforeCreate");
            data.name ??= "from hook";
          },
          afterCreate: () => events.push("afterCreate"),
          beforeUpdate: (doc, ctx) => events.push(`beforeUpdate:${Object.keys(ctx.changes).join()}`),
        },
      });
      await syncModels();
      const { document } = await Member.findOrCreate({ handle: "a" });
      expect(document.name).toBe("from hook");
      await Member.findOrCreate({ handle: "a" }); // found: no hooks
      await Member.update(document.id, { name: "B" });
      expect(events).toEqual(["beforeCreate", "afterCreate", "beforeUpdate:name"]);
    }));
});

describe.runIf(process.env.TEST_PG_CONNECTION_STRING)("findOrCreate under concurrency - postgres", () => {
  const [postgres] = eachIsolatedDialect().filter((d) => d.name === "postgres");

  async function clientOn(db, hooks) {
    const registry = new ModelRegistry();
    for (const model of MEMBER_MODELS) registry.define(model);
    await sync(db, registry);
    return new OrmClient(db, registry, hooks);
  }

  it("two connections racing for the same row: one creates, both get that row", () =>
    postgres.run(async (db, { openAnother }) => {
      // Both callers pass their lookup (nothing there), then wait for each other just before
      // inserting - the exact interleaving find-then-create loses.
      let arrived = 0;
      let release;
      const bothReady = new Promise((resolve) => (release = resolve));
      const hooks = new HookRegistry();
      hooks.on("member", "beforeCreate", async () => {
        if (++arrived === 2) release();
        await bothReady;
      });
      const a = await clientOn(db, hooks);
      const b = await clientOn(openAnother(), hooks);
      const where = { orgId: 1, email: "race@x" };
      const results = await Promise.all([a.models.member.findOrCreate(where), b.models.member.findOrCreate(where)]);
      expect(results.map((r) => r.created).sort()).toEqual([false, true]);
      expect(results[0].document.id).toBe(results[1].document.id);
      expect(await a.models.member.count(where)).toBe(1);
    }));

  it("inside a transaction, a lost race doesn't abort the caller's transaction (savepoint)", () =>
    postgres.run(async (db, { openAnother }) => {
      __resetGlobalStateForTests();
      connect(db);
      const other = openAnother();
      let raced = false;
      const Member = createModel("member", {
        fields: { id: { type: "integer" }, handle: { type: "char", unique: true }, name: { type: "char" } },
        hooks: {
          // Another connection commits the same row after our lookup, before our insert.
          beforeCreate: async (data) => {
            if (raced) return;
            raced = true;
            await other("member").insert({ id: 500, handle: data.handle, name: "theirs" });
          },
        },
      });
      await syncModels();
      const outcome = await transaction(async () => {
        const result = await Member.findOrCreate({ handle: "x" }, { name: "ours" });
        // The transaction is still usable after the failed insert.
        const again = await Member.create({ handle: "y" });
        return { result, again };
      });
      expect(outcome.result.created).toBe(false);
      expect(outcome.result.document.name).toBe("theirs");
      expect(await Member.count()).toBe(2);
    }));
});
