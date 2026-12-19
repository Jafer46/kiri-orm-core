import { describe, it, expect } from "vitest";
import { KNEX_ONLY } from "../helpers/query-path.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createConnection, closeConnection } from "../../src/index.js";
import { postgresAvailable, createIsolatedPgSchema } from "../helpers/dialects.js";
import { ModelRegistry } from "../../src/models/registry.js";
import { sync } from "../../src/schema/sync.js";
import { Repository } from "../../src/crud/repository.js";
import { compileFastFind } from "../../src/crud/fast-path.js";
import { defaultFieldTypeRegistry } from "../../src/fields/default-registry.js";
import { Value } from "../../src/crud/value.js";

/**
 * find()/findOne() written as SQL directly (crud/fast-path.js) against the same finds built with
 * Knex (`fastPath: false`), on one database: hundreds of generated filters, orders and pages must
 * return exactly the same records, or fail with the same error.
 */

// Two connections to one database: one with the direct path, one without.
async function withPair(dialect, fn) {
  if (dialect === "sqlite") {
    const dir = mkdtempSync(path.join(tmpdir(), "kiri-fast-"));
    const filename = path.join(dir, "db.sqlite");
    const fast = createConnection({ dialect, filename });
    const knex = createConnection({ dialect, filename, fastPath: false });
    try {
      return await fn({ fast, knex });
    } finally {
      await closeConnection(fast);
      await closeConnection(knex);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const isolated = await createIsolatedPgSchema();
  const fast = createConnection({ dialect, connectionString: isolated.connectionString });
  const knex = createConnection({ dialect, connectionString: isolated.connectionString, fastPath: false });
  try {
    return await fn({ fast, knex, connectionString: isolated.connectionString });
  } finally {
    await closeConnection(fast);
    await closeConnection(knex);
    await isolated.drop();
  }
}

const dialects = ["sqlite", ...(postgresAvailable() ? ["postgres"] : [])];

function defineItem(registry, table = undefined) {
  return registry.define({
    name: "item",
    ...(table ? { table } : {}),
    fields: {
      id: { type: "integer", required: true },
      name: { type: "char" },
      notes: { type: "text" },
      qty: { type: "integer" },
      price: { type: "float" },
      amount: { type: "decimal", precision: 10, scale: 2 },
      active: { type: "boolean" },
      day: { type: "date" },
      at: { type: "datetime" },
      status: { type: "enum", values: ["new", "open", "done"] },
      ref: { type: "uuid" },
    },
  });
}

// Deterministic data with NULLs, ties, mixed case and LIKE metacharacters.
function prng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const NAMES = ["Alpha", "alpha", "Émile", "émile", "beta_1", "beta%2", "Gamma*", "delta?", "[x]", "zeta"];
function rows(n) {
  const r = prng(7);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const maybe = (v) => (r() < 0.15 ? null : v);
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: maybe(pick(NAMES)),
    notes: maybe(`note ${i % 7}`),
    qty: maybe(Math.floor(r() * 10)),
    price: maybe(Math.round(r() * 1000) / 10),
    amount: maybe((Math.round(r() * 100000) / 100).toFixed(2)),
    active: maybe(r() < 0.5),
    day: maybe(`2024-0${1 + Math.floor(r() * 3)}-1${Math.floor(r() * 9)}`),
    at: maybe(new Date(Date.UTC(2024, 0, 1 + Math.floor(r() * 60), Math.floor(r() * 24)))),
    status: maybe(pick(["new", "open", "done"])),
    ref: maybe(`00000000-0000-4000-8000-${String(i % 5).padStart(12, "0")}`),
  }));
}

// Random queries over those rows.
const OPS_BY_TYPE = {
  integer: ["=", "!=", "<", "<=", ">", ">=", "in", "not in"],
  float: ["=", "!=", "<", ">=", "in"],
  decimal: ["=", "<", ">", "in"],
  char: ["=", "!=", "like", "ilike", "in", "not in", ">"],
  text: ["=", "like", "ilike"],
  boolean: ["=", "!="],
  date: ["=", "<", ">=", "in"],
  datetime: ["<", ">=", "=", "!="],
  enum: ["=", "!=", "in", "not in"],
  uuid: ["=", "in"],
};
const PATTERNS = ["%a%", "alpha", "ALPHA", "%émile", "beta\\_%", "beta_%", "%\\%%", "Gamma*", "%?", "[x]", "%", "_eta"];

function generator(model, data, seed) {
  const r = prng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const fields = Object.keys(model.fields);
  const sampleValue = (field) => {
    const value = pick(data)[field];
    if (value === null && r() < 0.5) return pick(data.filter((row) => row[field] !== null))[field];
    return value;
  };
  const INVALID = [["nope", "=", 1], ["qty", "=", "many"], ["qty", "in", 5], ["day", "=", "yesterday"], ["status", "=", "lost"]];
  const leaf = () => {
    if (r() < 0.02) return pick(INVALID);
    const field = pick(fields);
    const type = model.fields[field].type;
    const op = pick(OPS_BY_TYPE[type]);
    if (op === "like" || op === "ilike") return [field, op, pick(PATTERNS)];
    if (op === "in" || op === "not in") return [field, op, Array.from({ length: Math.floor(r() * 4) }, () => sampleValue(field))];
    const value = sampleValue(field);
    if (value === null && op !== "=" && op !== "!=") return [field, "=", null];
    return [field, op, value];
  };
  const node = (depth) => {
    const roll = r();
    if (depth >= 2 || roll < 0.5) return leaf();
    if (roll < 0.7) return ["|", node(depth + 1), node(depth + 1)];
    if (roll < 0.8) return ["!", node(depth + 1)];
    return [node(depth + 1), node(depth + 1)]; // nested implicit AND
  };
  const filter = () => {
    const roll = r();
    if (roll < 0.25) {
      const obj = {};
      for (let i = 0; i < 1 + Math.floor(r() * 2); i++) {
        const field = pick(fields);
        obj[field] = sampleValue(field);
      }
      return obj;
    }
    if (roll < 0.3) return r() < 0.5 ? {} : [];
    return Array.from({ length: 1 + Math.floor(r() * 3) }, () => node(0));
  };
  const options = () => {
    const o = {};
    if (r() < 0.6) o.orderBy = Array.from({ length: 1 + Math.floor(r() * 2) }, () => (r() < 0.5 ? "-" : "") + pick(fields)).filter((v, i, a) => a.findIndex((x) => x.replace("-", "") === v.replace("-", "")) === i);
    if (r() < 0.02) o.orderBy = "missing";
    if (r() < 0.5) o.limit = Math.floor(r() * 12) - (r() < 0.03 ? 20 : 0);
    if (r() < 0.3) o.offset = Math.floor(r() * 10);
    if (r() < 0.3) o.select = fields.filter(() => r() < 0.5);
    return o;
  };
  return () => ({ filter: filter(), options: options() });
}

async function outcome(fn) {
  try {
    return { rows: await fn() };
  } catch (error) {
    return { error: `${error.constructor.name}: ${error.message.replace(/^.* - /s, "")}` };
  }
}

// Results compared as sets when the query has no total order (SQL doesn't promise one).
function comparable(result, options) {
  if (!result.rows) return result;
  const ordered = options.orderBy !== undefined || options.offset !== undefined;
  return ordered ? result : { rows: [...result.rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
}

describe.skipIf(KNEX_ONLY).each(dialects)("find() written as SQL directly - %s", (dialect) => {
  it("returns exactly what the Knex-built find returns, for 400 generated queries", () =>
    withPair(dialect, async ({ fast, knex }) => {
      const registry = new ModelRegistry();
      const model = defineItem(registry);
      await sync(fast, registry);
      const data = rows(80);
      const fastRepo = new Repository(fast, model, defaultFieldTypeRegistry, registry);
      const knexRepo = new Repository(knex, model, defaultFieldTypeRegistry, registry);
      await fastRepo.createMany(data);

      const used = { fast: 0, knex: 0 };
      fast.on("query", (q) => (String(q.__knexQueryUid).startsWith("kiri") ? used.fast++ : used.knex++));
      const next = generator(model, data, dialect === "sqlite" ? 11 : 13);
      let nonEmpty = 0;
      let errors = 0;
      for (let i = 0; i < 400; i++) {
        const { filter, options } = next();
        const [a, b] = [await outcome(() => fastRepo.find(filter, options)), await outcome(() => knexRepo.find(filter, options))];
        const context = JSON.stringify({ i, filter, options });
        expect(comparable(a, options), context).toEqual(comparable(b, options));
        if (a.rows?.length) nonEmpty++;
        if (a.error) errors++;
        if (i % 50 === 0) {
          const one = [await outcome(() => fastRepo.findOne(filter, options)), await outcome(() => knexRepo.findOne(filter, options))];
          if (options.orderBy) expect(one[0], context).toEqual(one[1]);
        }
      }
      expect(nonEmpty).toBeGreaterThan(150); // the generated filters do match rows
      expect(errors).toBeGreaterThan(5); // and the bad ones fail the same way
      expect(used.fast).toBeGreaterThan(used.knex * 10); // and nearly all ran on the direct path
    }));

  it("writes: generated creates, updates and deletes leave the same rows as Knex's, with the same results", () =>
    withPair(dialect, async ({ fast, knex }) => {
      // The same model on two tables of one database: one written directly, one by Knex.
      const fastRegistry = new ModelRegistry();
      const knexRegistry = new ModelRegistry();
      const fastModel = defineItem(fastRegistry, "item_fast");
      const knexModel = defineItem(knexRegistry, "item_knex");
      await sync(fast, fastRegistry);
      await sync(knex, knexRegistry);
      const fastRepo = new Repository(fast, fastModel, defaultFieldTypeRegistry, fastRegistry);
      const knexRepo = new Repository(knex, knexModel, defaultFieldTypeRegistry, knexRegistry);
      const used = { fast: 0, knex: 0 };
      fast.on("query", (q) => (/^(insert|update|delete)/.test(q.sql) ? (String(q.__knexQueryUid).startsWith("kiri") ? used.fast++ : used.knex++) : 0));

      const data = rows(200);
      const next = generator(fastModel, data, dialect === "sqlite" ? 21 : 23);
      const r = prng(5);
      let nextId = 1;
      const both = async (fn) => [await outcome(() => fn(fastRepo)), await outcome(() => fn(knexRepo))];
      for (let i = 0; i < 300; i++) {
        const roll = r();
        let results;
        if (roll < 0.35) {
          // A batch of new rows (sometimes one that reuses an id: a unique violation on both).
          const batch = Array.from({ length: 1 + Math.floor(r() * 4) }, () => ({ ...data[nextId % data.length], id: nextId++ }));
          if (r() < 0.05) batch.push({ ...batch[0] });
          results = await both((repo) => (batch.length === 1 ? repo.create(batch[0]) : repo.createMany(batch)));
        } else if (roll < 0.88) {
          const { filter } = next();
          const source = data[Math.floor(r() * data.length)];
          const changes = {};
          for (const field of ["name", "qty", "price", "amount", "active", "day", "at", "status"]) if (r() < 0.3) changes[field] = source[field];
          if (r() < 0.3) changes.qty = Value.increment(1 + Math.floor(r() * 3));
          if (Object.keys(changes).length === 0) changes.notes = `n${i}`;
          results = await both((repo) => repo.update(filter, changes));
        } else {
          const { filter } = next();
          results = await both((repo) => repo.delete(filter));
        }
        const context = JSON.stringify({ i, results });
        expect(results[0], context).toEqual(results[1]);
        if (i % 10 === 0) expect(await fastRepo.find({}, { orderBy: "id" }), context).toEqual(await knexRepo.find({}, { orderBy: "id" }));
      }
      expect(await fastRepo.find({}, { orderBy: "id" })).toEqual(await knexRepo.find({}, { orderBy: "id" }));
      expect((await fastRepo.find({})).length).toBeGreaterThan(20);
      expect(used.fast).toBeGreaterThan(used.knex * 10);
    }));

  it("eager loading: generated `with` specs load the same records as Knex's", () =>
    withPair(dialect, async ({ fast, knex }) => {
      const registry = new ModelRegistry();
      registry.define({ name: "author", fields: { id: { type: "integer" }, name: { type: "char" } }, relations: { posts: { type: "hasMany", model: "post", foreignKey: "authorId" } } });
      const Post = registry.define({
        name: "post",
        fields: { id: { type: "integer" }, authorId: { type: "integer" }, title: { type: "char" }, views: { type: "integer" } },
        relations: {
          author: { type: "belongsTo", model: "author", foreignKey: "authorId" },
          comments: { type: "hasMany", model: "comment", foreignKey: "postId" },
        },
      });
      registry.define({ name: "comment", fields: { id: { type: "integer" }, postId: { type: "integer" }, likes: { type: "integer" }, body: { type: "char" } } });
      await sync(fast, registry);
      const r = prng(3);
      const repo = (db, name) => new Repository(db, registry.getModel(name), defaultFieldTypeRegistry, registry);
      await repo(fast, "author").createMany(Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: `a${i}` })));
      await repo(fast, "post").createMany(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, authorId: r() < 0.1 ? null : 1 + (i % 6), title: `t${i % 7}`, views: r() < 0.2 ? null : Math.floor(r() * 50) })));
      await repo(fast, "comment").createMany(Array.from({ length: 120 }, (_, i) => ({ id: i + 1, postId: 1 + Math.floor(r() * 30), likes: r() < 0.2 ? null : Math.floor(r() * 9), body: `b${i % 5}` })));

      const pick = (list) => list[Math.floor(r() * list.length)];
      const spec = () => {
        const comments = {};
        if (r() < 0.5) comments.where = pick([[["likes", ">", 3]], { body: "b1" }, [["|", ["likes", "=", null], ["likes", "<", 2]]], []]);
        if (r() < 0.6) comments.orderBy = pick(["-likes", "body", ["-id"], [["likes", "asc", "last"]]]);
        if (r() < 0.4) comments.limit = Math.floor(r() * 4);
        if (r() < 0.2) comments.offset = Math.floor(r() * 3);
        if (r() < 0.3) comments.select = ["body"];
        return pick([{ comments }, { author: {}, comments }, { author: { with: ["posts"] } }, ["author", "comments"]]);
      };
      for (let i = 0; i < 120; i++) {
        const filter = pick([{ id: 1 + Math.floor(r() * 30) }, [["id", "<=", 1 + Math.floor(r() * 30)]], {}]);
        const options = { with: spec(), orderBy: "id", ...(r() < 0.3 ? { limit: 5 } : {}) };
        const [a, b] = [await outcome(() => repo(fast, "post").find(filter, options)), await outcome(() => repo(knex, "post").find(filter, options))];
        expect(a, JSON.stringify({ i, filter, options })).toEqual(b);
      }
      expect(Post).toBeDefined();
    }));

  it("joins the open transaction, explicit or not, and sees its uncommitted rows", () =>
    withPair(dialect, async ({ fast }) => {
      const registry = new ModelRegistry();
      const model = defineItem(registry);
      await sync(fast, registry);
      const repo = new Repository(fast, model, defaultFieldTypeRegistry, registry);
      await fast.transaction(async (trx) => {
        await repo.create({ id: 1, name: "inside" });
        expect((await repo.findOne({ id: 1 }))?.name).toBe("inside");
        expect((await repo.find({ name: "inside" }, { trx })).length).toBe(1);
        await trx.rollback();
      }).catch(() => {});
      expect(await repo.findOne({ id: 1 })).toBeNull();
    }));

  it("fires query / query-response events like Knex, and query-error with Knex's message", () =>
    withPair(dialect, async ({ fast }) => {
      const registry = new ModelRegistry();
      const model = defineItem(registry);
      await sync(fast, registry);
      const repo = new Repository(fast, model, defaultFieldTypeRegistry, registry);
      await repo.create({ id: 1, name: "a" });
      const seen = [];
      fast.on("query", (q) => seen.push(["query", q.method, q.sql, q.bindings]));
      fast.on("query-response", (rows, q) => seen.push(["response", rows.length, q.sql]));
      fast.on("query-error", (error, q) => seen.push(["error", q.sql]));
      await repo.find({ id: 1 });
      expect(seen[0]).toEqual(["query", "select", expect.stringMatching(/^select .* from "item" where "id" = (\?|\$1)$/), [1]]);
      expect(seen[1]).toEqual(["response", 1, seen[0][2]]);

      await fast.schema.dropTable("item");
      seen.length = 0;
      const error = await repo.find({ id: 1 }).catch((e) => e);
      expect(error.message).toMatch(dialect === "sqlite" ? /^select \* from "item" where "id" = 1 - no such table: item$/ : /- relation "item" does not exist$/);
      expect(seen.map((s) => s[0])).toContain("error");
    }));

  it("declines what it doesn't write: relation paths, computed fields, locks", () => {
    const registry = new ModelRegistry();
    registry.define({ name: "owner", fields: { id: { type: "integer" }, name: { type: "char" } } });
    const model = registry.define({
      name: "thing",
      fields: { id: { type: "integer" }, ownerId: { type: "integer" }, title: { type: "char" } },
      computed: { loud: { depends: ["title"], compute: (r) => r.title?.toUpperCase(), search: (op, v) => [["title", op, v]] } },
      relations: { owner: { type: "belongsTo", model: "owner", foreignKey: "ownerId" } },
    });
    const db = { client: { config: { client: dialect === "sqlite" ? "better-sqlite3" : "pg" } } };
    const compile = (filter, options = {}) => compileFastFind(db, model, filter, null, options, defaultFieldTypeRegistry);
    expect(compile({ title: "x" })).not.toBeNull();
    expect(compile([["owner.name", "=", "x"]])).toBeNull();
    expect(compile([["loud", "=", "X"]])).toBeNull();
    expect(compile({ loud: "X" })).toBeNull();
    // NULL placement is written directly since 0.4.0, as each database's own NULLS FIRST/LAST.
    expect(compile({}, { orderBy: [["title", "asc", "first"]] }).sql).toMatch(dialect === "sqlite" ? /"title" asc, "id" asc/ : /"title" asc nulls first/);
    expect(compile({}, { orderBy: "title" }).sql).toMatch(dialect === "sqlite" ? /"title" asc nulls last/ : /"title" asc, "id"/);
    expect(compile({}, { lock: "update" })).toBeNull();
    expect(compile({ title: undefined })).toBeNull();
    const custom = { client: { config: { client: "pg", wrapIdentifier: (v) => v } } };
    expect(compileFastFind(custom, model, {}, null, {}, defaultFieldTypeRegistry)).toBeNull();
  });

  it("keeps working when the table changes shape under a cached statement", () =>
    withPair(dialect, async ({ fast }) => {
      const registry = new ModelRegistry();
      const model = registry.define({ name: "box", fields: { id: { type: "integer" }, label: { type: "char" } } });
      await sync(fast, registry);
      const repo = new Repository(fast, model, defaultFieldTypeRegistry, registry);
      await repo.create({ id: 1, label: "a" });
      for (let i = 0; i < 3; i++) expect((await repo.findOne({ id: 1 })).label).toBe("a");
      // Same table rebuilt with another column type and an extra column, on this connection.
      await fast.schema.dropTable("box");
      await fast.schema.createTable("box", (t) => {
        t.integer("extra");
        t.text("label");
        t.integer("id");
      });
      await fast("box").insert({ id: 1, label: "b", extra: 5 });
      for (let i = 0; i < 3; i++) expect((await repo.findOne({ id: 1 })).label).toBe("b");
    }));

  if (dialect === "postgres") {
    it("Postgres: a column type changed by another process is recovered from outside a transaction", () =>
      withPair(dialect, async ({ fast, knex }) => {
        const registry = new ModelRegistry();
        const model = registry.define({ name: "box", fields: { id: { type: "integer" }, label: { type: "char" } } });
        await sync(fast, registry);
        const repo = new Repository(fast, model, defaultFieldTypeRegistry, registry);
        await repo.create({ id: 1, label: "a" });
        for (let i = 0; i < 4; i++) await repo.findOne({ id: 1 }); // prepared on the pooled connections
        await knex.raw(`alter table "box" alter column "label" type varchar(50)`); // the other pool
        await knex.raw(`alter table "box" add column "extra" integer`);
        for (let i = 0; i < 4; i++) expect((await repo.findOne({ id: 1 })).label).toBe("a");
      }));

    it("Postgres: preparedStatements: false sends unnamed statements", () =>
      withPair(dialect, async ({ connectionString }) => {
        const db = createConnection({ dialect: "postgres", connectionString, preparedStatements: false });
        try {
          const registry = new ModelRegistry();
          const model = registry.define({ name: "box", fields: { id: { type: "integer" }, label: { type: "char" } } });
          await sync(db, registry);
          const repo = new Repository(db, model, defaultFieldTypeRegistry, registry);
          await repo.create({ id: 1, label: "a" });
          expect((await repo.findOne({ id: 1 })).label).toBe("a");
          const { rows } = await db.raw("select count(*)::int as n from pg_prepared_statements where name like 'kiri_%'");
          expect(rows[0].n).toBe(0);
        } finally {
          await closeConnection(db);
        }
      }));
  }
});
