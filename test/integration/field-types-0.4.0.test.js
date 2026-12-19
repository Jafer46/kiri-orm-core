import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { eachDialect, withConnection } from "../helpers/dialects.js";
import { makeApi } from "../helpers/select-fixture.js";
import { ValidationError } from "../../src/crud/errors.js";
import { ModelRegistry } from "../../src/models/registry.js";
import { sync } from "../../src/schema/sync.js";
import { diffSchema } from "../../src/migrations/diff.js";
import { generateMigration } from "../../src/migrations/generate.js";
import { applyMigration, rollbackMigration } from "../../src/migrations/apply.js";
import { MigrationSafetyError } from "../../src/migrations/errors.js";
import { generateCreateSchema, generateReadSchema } from "../../src/dto/index.js";

/** 0.4.0 stage 5: bigint, time, binary, array, generated columns - the same values on both databases. */
const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  ["repository", "client", "global"].map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, run: dialect.run }))
);
const MAX = 9223372036854775807n;
const MIN = -9223372036854775808n;

const MODELS = [
  {
    name: "thing",
    fields: {
      id: { type: "integer", required: true },
      big: { type: "bigint" },
      count: { type: "integer" },
      active: { type: "boolean" },
      seenAt: { type: "datetime" },
      price: { type: "decimal" },
      opens: { type: "time" },
      data: { type: "binary", maxLength: 8 },
      tags: { type: "array", of: "char", maxLength: 10 },
      nums: { type: "array", of: "integer" },
      flags: { type: "array", of: "boolean" },
      ids: { type: "array", of: "uuid" },
      first: { type: "char" },
      last: { type: "char" },
      full: { type: "text", generated: "first || ' ' || last", index: true },
      twice: { type: "integer", generated: "count * 2" },
    },
    relations: { parts: { type: "hasMany", model: "part", foreignKey: "thingId" } },
  },
  { name: "part", fields: { id: { type: "integer", required: true }, thingId: { type: "integer" }, weight: { type: "bigint" } } },
];

describe.each(MATRIX)("field types - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, MODELS);
      return fn({ thing: api.handle("thing"), part: api.handle("part"), db });
    });
  const make = (thing, data) => (thing.create ? thing.create(data) : null);

  describe("bigint", () => {
    it("every digit of a 64-bit value, through create, find, filters and aggregates", () =>
      setup(async ({ thing }) => {
        const a = await make(thing, { big: MAX, count: 3, active: true, seenAt: new Date(1700000000000), price: "1.50" });
        await make(thing, { big: MIN, count: 4, active: false });
        await make(thing, { big: 12n, count: 5 });
        expect(a.big).toBe(MAX);
        const [read] = await thing.find({ big: MAX });
        expect(read.big).toBe(MAX);
        // the rest of a row read with exact integers keeps its types
        expect(read.count).toBe(3);
        expect(read.active).toBe(true);
        expect(read.seenAt.getTime()).toBe(1700000000000);
        expect(read.price).toBe("1.50");
        expect(await thing.pluck("big", [["big", ">", 0n]], { orderBy: "big" })).toEqual([12n, MAX]);
        expect(await thing.pluck("big", [["big", "between", [MIN, 0n]]])).toEqual([MIN]);
        expect(await thing.aggregate({}, { aggregates: { hi: { max: "big" }, lo: { min: "big" }, total: { sum: "count" } } })).toEqual([{ hi: MAX, lo: MIN, total: 12 }]);
        expect(await thing.aggregate([["big", "<", MAX]], { aggregates: { s: { sum: "big" } } })).toEqual([{ s: MIN + 12n }]);
        expect(await thing.distinct("big")).toEqual([MIN, 12n, MAX]);
      }));

    it("accepts exact input only, and stays exact through eager loads", () =>
      setup(async ({ thing, part }) => {
        await expect(make(thing, { big: 2 ** 60 })).rejects.toThrow(/lost digits/);
        expect((await make(thing, { big: "-42" })).big).toBe(-42n);
        expect((await make(thing, { big: 7 })).big).toBe(7n);
        const t = await make(thing, { big: 1n });
        await make(part, { thingId: t.id, weight: MAX - 1n });
        const [withParts] = await thing.find({ id: t.id }, { with: ["parts"] });
        expect(withParts.parts[0].weight).toBe(MAX - 1n);
      }));
  });

  describe("time, binary, array", () => {
    it("round-trip in their canonical form", () =>
      setup(async ({ thing }) => {
        const bytes = Buffer.from([0, 255, 7]);
        const id1 = "0e6f8b6a-55b1-4a3e-9d38-3a9b2f5d4a10";
        const t = await make(thing, { opens: "9:05", data: bytes, tags: ["a", 'q"x', "back\\slash", "c,d"], nums: [3, 1, 2], flags: [true, false], ids: [id1] });
        const [read] = await thing.find({ id: t.id });
        expect(read.opens).toBe("09:05:00");
        expect(read.data.equals(bytes)).toBe(true);
        expect(read.tags).toEqual(["a", 'q"x', "back\\slash", "c,d"]);
        expect(read.nums).toEqual([3, 1, 2]);
        expect(read.flags).toEqual([true, false]);
        expect(read.ids).toEqual([id1]);
        expect((await make(thing, { opens: "23:59:59.250000", tags: [] })).opens).toBe("23:59:59.25");
        expect((await thing.find({ tags: [] }))).toHaveLength(1);
      }));

    it("filter as their type allows", () =>
      setup(async ({ thing }) => {
        await make(thing, { opens: "08:00", tags: ["urgent", "a"], nums: [1, 2], flags: [true], data: Buffer.from("hi") });
        await make(thing, { opens: "13:30", tags: ["b"], nums: [3], flags: [false] });
        expect(await thing.pluck("opens", [["opens", "<", "12:00"]])).toEqual(["08:00:00"]);
        expect(await thing.pluck("opens", [["tags", "contains", "urgent"]])).toEqual(["08:00:00"]);
        expect(await thing.pluck("opens", { tags: { contains: "b" } })).toEqual(["13:30:00"]);
        expect(await thing.pluck("opens", [["nums", "contains", 3]])).toEqual(["13:30:00"]);
        expect(await thing.pluck("opens", [["flags", "contains", false]])).toEqual(["13:30:00"]);
        expect(await thing.pluck("opens", { tags: ["urgent", "a"] })).toEqual(["08:00:00"]);
        expect(await thing.pluck("opens", { tags: ["a", "urgent"] })).toEqual([]); // order counts
        expect(await thing.pluck("opens", { data: Buffer.from("hi") })).toEqual(["08:00:00"]);
        expect(await thing.pluck("opens", [["nums", "contains", "1"]])).toEqual(["08:00:00"]); // cast like the element
        await expect(thing.find([["tags", ">", ["a"]]])).rejects.toThrow(/doesn't apply to array/);
        await expect(thing.find([["data", "like", "x%"]])).rejects.toThrow(/doesn't apply to binary/);
      }));

    it("refuse what isn't their type", () =>
      setup(async ({ thing }) => {
        await expect(make(thing, { opens: "24:00" })).rejects.toThrow(ValidationError);
        await expect(make(thing, { opens: new Date() })).rejects.toThrow(/time zone/);
        await expect(make(thing, { data: "text" })).rejects.toThrow(/Buffer.from/);
        await expect(make(thing, { data: Buffer.alloc(9) })).rejects.toThrow(/at most 8 bytes/);
        await expect(make(thing, { tags: ["x".repeat(11)] })).rejects.toThrow(/item 0/);
        await expect(make(thing, { nums: [1, null] })).rejects.toThrow(/no null/);
        await expect(make(thing, { nums: ["one"] })).rejects.toThrow(ValidationError);
      }));
  });

  describe("generated columns", () => {
    it("are computed by the database, read-only, filterable and sortable", () =>
      setup(async ({ thing }) => {
        const t = await make(thing, { first: "Ada", last: "Lovelace", count: 2 });
        expect(t.full).toBe("Ada Lovelace");
        expect(t.twice).toBe(4);
        await make(thing, { first: "Alan", last: "Turing", count: 5 });
        expect(await thing.pluck("full", [["twice", ">", 5]])).toEqual(["Alan Turing"]);
        expect(await thing.pluck("full", {}, { orderBy: "-full" })).toEqual(["Alan Turing", "Ada Lovelace"]);
        await expect(make(thing, { first: "x", full: "no" })).rejects.toThrow(/generated by the database/);
        if (surface !== "repository") await expect(thing.updateMany({ id: t.id }, { twice: 1 })).rejects.toThrow(/generated/);
      }));
  });

  if (surface !== "repository") {
    it("documents: in-place edits are changes; save reads generated values back; JSON writes BigInt as text", () =>
      setup(async ({ thing }) => {
        const t = await thing.create({ big: MAX, tags: ["a"], data: Buffer.from([1]), first: "Ada", last: "L", count: 1 });
        t.tags.push("b");
        t.data[0] = 9;
        t.last = "King";
        await t.save();
        expect(t.full).toBe("Ada King"); // recomputed by the database, read back
        const [read] = await thing.find({ id: t.id });
        expect(read.tags).toEqual(["a", "b"]);
        expect(read.data[0]).toBe(9);
        expect(JSON.parse(JSON.stringify(read)).big).toBe("9223372036854775807");
        const untouched = await thing.findById(t.id);
        expect(Object.keys(untouched).length).toBeGreaterThan(0);
        await untouched.save(); // nothing changed: nothing to write
      }));
  }
});

describe.each(eachDialect())("field types in migrations and DTOs - $name", ({ connect }) => {
  it("an existing table gains every new type and a generated column, and loses them on rollback", () =>
    withConnection(connect, async (db) => {
      const before = new ModelRegistry();
      before.define({ name: "gadget", fields: { id: { type: "integer", required: true }, n: { type: "integer" } } });
      await sync(db, before);
      await db("gadget").insert({ id: 1, n: 21 });

      const after = new ModelRegistry();
      after.define({
        name: "gadget",
        fields: {
          id: { type: "integer", required: true },
          n: { type: "integer" },
          big: { type: "bigint" },
          opens: { type: "time" },
          data: { type: "binary" },
          tags: { type: "array", of: "text" },
          twice: { type: "integer", generated: "n * 2", index: true }, // indexed: a rollback drops the index too
        },
      });
      const plan = await diffSchema(db, after);
      expect(plan.fieldChanges.gadget.addFields.sort()).toEqual(["big", "data", "opens", "tags", "twice"]);
      const migration = generateMigration(plan, after);
      await applyMigration(db, migration);
      const row = await db("gadget").where({ id: 1 }).first();
      expect(Number(row.twice)).toBe(42); // computed for the row that was already there

      // changing a generated expression is a type change: never migrated automatically
      await sync(db, after); // record the migrated state, as the migration runner does
      await sync(db, after); // and again: SQLite's table_info hides generated columns - sync must not re-add one
      const changed = new ModelRegistry();
      changed.define({ name: "gadget", fields: { ...after.getModel("gadget").fields, twice: { type: "integer", generated: "n * 3", index: true } } });
      const replan = await diffSchema(db, changed);
      expect(replan.fieldChanges.gadget.typeChanges.map((c) => c.fieldName)).toEqual(["twice"]);
      expect(() => generateMigration(replan, changed)).toThrow(MigrationSafetyError);

      await rollbackMigration(db, migration);
      expect(Object.keys(await db("gadget").columnInfo()).sort()).toEqual(["id", "n"]);
    }));

  it("a generated column added or dropped together with the columns it reads, both ways (Postgres refuses the wrong order)", () =>
    withConnection(connect, async (db) => {
      const define = (fields) => {
        const registry = new ModelRegistry();
        registry.define({ name: "person", fields: { id: { type: "integer", required: true }, ...fields } });
        return registry;
      };
      const plain = define({});
      const full = define({ first: { type: "char" }, last: { type: "char" }, whole: { type: "char", generated: "first || ' ' || last" } });
      await sync(db, plain);
      await db("person").insert({ id: 1 });

      // Added together: the rollback drops the generated column before what it reads.
      const add = generateMigration(await diffSchema(db, full), full);
      await applyMigration(db, add);
      await db("person").where({ id: 1 }).update({ first: "Ann", last: "Lee" });
      expect((await db("person").first()).whole).toBe("Ann Lee");
      await rollbackMigration(db, add);
      expect(Object.keys(await db("person").columnInfo()).sort()).toEqual(["id"]);

      // Dropped together: up drops the generated one first, the rollback re-adds it last.
      await applyMigration(db, add);
      await sync(db, full); // record the migrated state, as the migration runner does
      const drop = generateMigration(await diffSchema(db, plain), plain, { allowDestructive: true });
      await applyMigration(db, drop);
      expect(Object.keys(await db("person").columnInfo()).sort()).toEqual(["id"]);
      await rollbackMigration(db, drop);
      await db("person").where({ id: 1 }).update({ first: "Bo", last: "Ng" });
      expect((await db("person").first()).whole).toBe("Bo Ng");
    }));

  it("DTOs: bigint as digits, arrays as arrays, generated fields read-only", () => {
    const registry = new ModelRegistry();
    for (const model of MODELS) registry.define(model);
    const model = registry.getModel("thing");
    const create = generateCreateSchema(model);
    expect(create.properties.big).toMatchObject({ type: "string", pattern: "^-?\\d+$" });
    expect(create.properties.tags).toEqual({ type: "array", items: { type: "string", maxLength: 10 } });
    expect(create.properties.data).toMatchObject({ type: "string", contentEncoding: "base64" });
    expect("full" in create.properties).toBe(false);
    expect(generateReadSchema(model).properties.full.readOnly).toBe(true);
  });
});
