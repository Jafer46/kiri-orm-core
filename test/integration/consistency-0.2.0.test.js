import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels } from "../../src/global/index.js";
import { __resetGlobalStateForTests, state } from "../../src/global/state.js";
import {
  DatabaseConstraintError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
  translateDatabaseError,
} from "../../src/crud/database-errors.js";
import { likeToGlob } from "../../src/domain/compile.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/** 0.2.0: the same errors, `like` semantics and NULL ordering on SQLite and Postgres. */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};

describe("likeToGlob (unit)", () => {
  it("maps % and _ and escapes GLOB's own wildcards", () => {
    expect(likeToGlob("Ann%")).toBe("Ann*");
    expect(likeToGlob("a_c")).toBe("a?c");
    expect(likeToGlob("[x]*?")).toBe("[[]x][*][?]");
  });
});

describe.each(eachIsolatedDialect())("0.2.0 consistency - $name", ({ name: dialect, run }) => {
  const models = () => {
    const Org = createModel("org", { fields: { id: { type: "integer" }, name: { type: "char", unique: true } } });
    const User = createModel("user", {
      fields: {
        id: { type: "integer" },
        orgId: { type: "integer" },
        email: { type: "char", required: true },
        role: { type: "enum", values: ["admin", "member"] },
        nick: { type: "char" },
        score: { type: "integer" },
      },
      relations: { org: { type: "belongsTo", model: "org", foreignKey: "orgId" } },
      constraints: { unique: [["orgId", "email"]] },
    });
    return { Org, User };
  };

  describe("database errors", () => {
    it("a unique violation is a UniqueViolationError naming the fields, for single and multi-field keys", () =>
      run(async (db) => {
        useGlobal(db);
        const { Org, User } = models();
        await syncModels();
        await Org.create({ id: 1, name: "acme" });
        const single = await Org.create({ name: "acme" }).catch((e) => e);
        expect(single).toBeInstanceOf(UniqueViolationError);
        expect(single).toBeInstanceOf(DatabaseConstraintError);
        expect(single).toMatchObject({ model: "org", fields: ["name"] });
        expect(single.cause).toBeDefined();
        expect(typeof single.code).toBe("string");

        await User.create({ orgId: 1, email: "a@x" });
        const multi = await User.createMany([{ orgId: 1, email: "a@x" }]).catch((e) => e);
        expect(multi).toBeInstanceOf(UniqueViolationError);
        expect(multi.fields).toEqual(["orgId", "email"]);

        const u = await User.create({ orgId: 1, email: "b@x" });
        u.email = "a@x";
        await expect(u.save()).rejects.toBeInstanceOf(UniqueViolationError);
        await expect(User.updateMany({ email: "b@x" }, { email: "a@x" })).rejects.toBeInstanceOf(UniqueViolationError);
      }));

    it("foreign key, not-null and check violations get their own classes", () =>
      run(async (db) => {
        useGlobal(db);
        const { User } = models();
        await syncModels();
        const fk = await User.create({ orgId: 99, email: "a@x" }).catch((e) => e);
        expect(fk).toBeInstanceOf(ForeignKeyViolationError);

        // Not-null and check are caught by validation first; raw inserts reach the database's own checks.
        const model = state.registry.getModel("user");
        const nn = await db("user").insert({ email: null }).catch((e) => translateDatabaseError(e, model));
        expect(nn).toBeInstanceOf(NotNullViolationError);
        expect(nn.fields).toEqual(["email"]);
        const check = await db("user").insert({ email: "c@x", role: "owner" }).catch((e) => translateDatabaseError(e, model));
        expect(check).toBeInstanceOf(CheckViolationError);
      }));
  });

  describe("like / ilike", () => {
    it("`like` is case-sensitive and `ilike` case-insensitive on both databases, including non-ASCII", () =>
      run(async (db) => {
        useGlobal(db);
        const { User } = models();
        await syncModels();
        await User.createMany(["Ann@x", "ann@x", "ÉLodie@x", "élodie@x", "a_b@x", "axb@x"].map((email, id) => ({ id: id + 1, email })));
        const emails = async (filter) => (await User.find(filter, { orderBy: "id" })).map((u) => u.email);
        expect(await emails([["email", "like", "Ann%"]])).toEqual(["Ann@x"]);
        expect(await emails([["email", "ilike", "ann%"]])).toEqual(["Ann@x", "ann@x"]);
        expect(await emails([["email", "ilike", "élodie%"]])).toEqual(["ÉLodie@x", "élodie@x"]);
        expect(await emails([["email", "like", "a_b%"]])).toEqual(["a_b@x", "axb@x"]); // _ is any one character
        expect(await emails([["email", "like", "%[%"]])).toEqual([]); // GLOB's [ is literal here
      }));
  });

  describe("NULL ordering", () => {
    it("NULLs sort last ascending and first descending on both databases (since 0.4.0); `nulls` overrides", () =>
      run(async (db) => {
        useGlobal(db);
        const { User } = models();
        await syncModels();
        await User.createMany([
          { id: 1, email: "a", score: 2 },
          { id: 2, email: "b", score: null },
          { id: 3, email: "c", score: 1 },
        ]);
        const ids = async (orderBy) => (await User.find({}, { orderBy })).map((u) => u.id);
        // The default (before 0.4.0, SQLite sorted NULL as the smallest value and Postgres as the largest).
        expect(await ids("score")).toEqual([3, 1, 2]);
        expect(await ids("-score")).toEqual([2, 1, 3]);
        expect(await User.pluck("score", {}, { orderBy: "score" })).toEqual([1, 2, null]);
        // Asked for: the same on both.
        expect(await ids([["score", "asc", "last"]])).toEqual([3, 1, 2]);
        expect(await ids([["score", "asc", "first"]])).toEqual([2, 3, 1]);
        expect(await ids({ field: "score", direction: "desc", nulls: "first" })).toEqual([2, 1, 3]);
        expect(await ids({ field: "score", direction: "desc", nulls: "last" })).toEqual([1, 3, 2]);
        await expect(User.find({}, { orderBy: [["score", "asc", "middle"]] })).rejects.toThrow(/nulls/);
      }));

    it.runIf(dialect === "sqlite")("a sorted read of an indexed nullable column uses the index (no full sort)", () =>
      run(async (db) => {
        useGlobal(db);
        const Post = createModel("post", { fields: { id: { type: "integer" }, views: { type: "integer", index: true } } });
        await syncModels();
        const sqls = [];
        db.on("query", (q) => sqls.push(q));
        // Both directions, the default NULL placement and an explicit one: written as SQLite's own
        // NULLS FIRST/LAST, which still reads the index in order.
        for (const orderBy of ["-views", "views", [["views", "asc", "first"]], [["views", "desc", "last"]]]) {
          await Post.find({}, { orderBy, limit: 10 });
        }
        db.removeAllListeners("query");
        const ordered = sqls.filter((x) => /order by/i.test(x.sql));
        expect(ordered).toHaveLength(4);
        for (const q of ordered) {
          const plan = (await db.raw(`EXPLAIN QUERY PLAN ${q.sql}`, q.bindings)).map((r) => r.detail).join(" | ");
          expect(plan).not.toMatch(/TEMP B-TREE FOR ORDER BY/);
          expect(plan).toMatch(/INDEX/);
        }
        expect(ordered[1].sql).toMatch(/nulls last/i);
      }));
  });
});

describe("SQLite journal mode (0.2.0)", () => {
  it("a database file opens in WAL with synchronous NORMAL; `wal: false` switches back; :memory: is untouched", async () => {
    const { createConnection } = await import("../../src/connection.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "kiri-wal-"));
    const pragma = async (db, name) => Object.values((await db.raw(`PRAGMA ${name}`))[0])[0];
    try {
      const filename = join(dir, "app.db");
      let db = createConnection({ dialect: "sqlite", filename });
      expect(await pragma(db, "journal_mode")).toBe("wal");
      expect(await pragma(db, "synchronous")).toBe(1); // NORMAL
      await db.destroy();
      db = createConnection({ dialect: "sqlite", filename, wal: false });
      expect(await pragma(db, "journal_mode")).toBe("delete");
      expect(await pragma(db, "synchronous")).toBe(2); // FULL
      await db.destroy();
      db = createConnection({ dialect: "sqlite", filename: ":memory:" });
      expect(await pragma(db, "journal_mode")).toBe("memory");
      await db.destroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.each(eachIsolatedDialect())("compact change tracking (0.2.0) - $name", ({ run }) => {
  it("in-place edits of json and Date values are still seen; `original` is a copy", () =>
    run(async (db) => {
      __resetGlobalStateForTests();
      connect(db);
      const { ENTITY_META } = await import("../../src/uow/entity.js");
      const Doc = createModel("doc", { fields: { id: { type: "integer" }, meta: { type: "json" }, at: { type: "datetime" } } });
      await syncModels();
      await Doc.create({ id: 1, meta: { tags: ["a"] }, at: new Date("2026-01-01T00:00:00Z") });
      const doc = await Doc.findOne({ id: 1 });
      doc.meta.tags.push("b");
      doc.at.setUTCFullYear(2027);
      const original = doc[ENTITY_META].original;
      expect(original.meta).toEqual({ tags: ["a"] });
      expect(original.at.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      original.meta.tags.push("zzz"); // a copy: changes nothing
      await doc.save();
      const again = await Doc.findOne({ id: 1 });
      expect(again.meta).toEqual({ tags: ["a", "b"] });
      expect(again.at.getUTCFullYear()).toBe(2027);
      expect(doc[ENTITY_META].original.meta).toEqual({ tags: ["a", "b"] }); // clean after the save
    }));
});
