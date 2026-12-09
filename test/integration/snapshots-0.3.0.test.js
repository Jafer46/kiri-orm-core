import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels, getConnection, ENTITY_META } from "../../src/index.js";
import { __resetGlobalStateForTests, state } from "../../src/global/state.js";
import { fromRows } from "../../src/crud/row-mapping.js";
import { originalValues } from "../../src/uow/entity.js";
import { defaultFieldTypeRegistry } from "../../src/fields/default-registry.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/**
 * 0.3.0: a document's snapshot is taken straight from the driver's row, values are read by
 * per-type fast paths, and a document carries no metadata object of its own. Dirty tracking must
 * catch exactly what it caught before.
 */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};

function defineItem() {
  return createModel("item", {
    fields: {
      id: { type: "integer" },
      name: { type: "char" },
      active: { type: "boolean" },
      price: { type: "decimal", precision: 10, scale: 2 },
      meta: { type: "json" },
      on: { type: "date" },
      at: { type: "datetime" },
    },
  });
}

/** Counts the UPDATE statements `fn` sends. */
async function updatesDuring(fn) {
  let updates = 0;
  const listener = (query) => {
    if (/^\s*update\b/i.test(query.sql)) updates++;
  };
  const client = getConnection().client;
  client.on("query", listener);
  try {
    await fn();
  } finally {
    client.removeListener("query", listener);
  }
  return updates;
}

describe.each(eachIsolatedDialect())("snapshots taken from driver rows - $name", ({ name: dialect, run }) => {
  it("in-place edits to json and datetime values are still saved", () =>
    run(async (db) => {
      useGlobal(db);
      const Item = defineItem();
      await syncModels();
      const { id } = await Item.create({ name: "a", meta: { tags: ["x"] }, at: new Date("2024-01-01T00:00:00Z") });

      const doc = await Item.findOne({ id });
      doc.meta.tags.push("y");
      doc.at.setUTCFullYear(2030);
      expect(originalValues(doc).meta).toEqual({ tags: ["x"] }); // the snapshot shares no object with the document
      expect(originalValues(doc).at.toISOString()).toBe("2024-01-01T00:00:00.000Z");
      await doc.save();

      const stored = await Item.findOne({ id });
      expect(stored.meta).toEqual({ tags: ["x", "y"] });
      expect(stored.at.toISOString()).toBe("2030-01-01T00:00:00.000Z");
    }));

  it("an unchanged document saves nothing, every field type included", () =>
    run(async (db) => {
      useGlobal(db);
      const Item = defineItem();
      await syncModels();
      await Item.create({ name: "a", active: true, price: "1.50", meta: { b: [1, { c: null }] }, on: "2024-02-29", at: new Date(5) });
      await Item.create({ name: null, active: null, price: null, meta: null, on: null, at: null });
      const docs = await Item.find({}, { orderBy: "id" });
      expect(await updatesDuring(() => Promise.all(docs.map((d) => d.save())))).toBe(0);
    }));

  it("JSON stored with other formatting doesn't make a document look changed", () =>
    run(async (db) => {
      useGlobal(db);
      const Item = defineItem();
      await syncModels();
      const { id } = await Item.create({ name: "a" });
      // Written by another tool, with spaces (Postgres' jsonb normalizes it; SQLite keeps the text).
      await getConnection()("item").where({ id }).update({ meta: dialect === "postgres" ? db.raw(`'{ "a" : 1 }'::jsonb`) : '{ "a" : 1 }' });
      const doc = await Item.findOne({ id });
      expect(doc.meta).toEqual({ a: 1 });
      expect(await updatesDuring(() => doc.save())).toBe(0);
      doc.meta.a = 2;
      expect(await updatesDuring(() => doc.save())).toBe(1);
      expect((await Item.findOne({ id })).meta).toEqual({ a: 2 });
    }));

  it("a partial read, an identity-map merge and ENTITY_META keep working", () =>
    run(async (db) => {
      useGlobal(db);
      const Item = defineItem();
      await syncModels();
      const { id } = await Item.create({ name: "a", price: "2.00" });
      const partial = await Item.findOne({ id }, { select: ["name"] });
      partial.price = "3.00"; // not loaded, set and saved anyway
      await partial.save();
      expect((await Item.findOne({ id })).price).toBe("3.00");
      expect(await updatesDuring(() => partial.save())).toBe(0); // now clean
      expect(partial[ENTITY_META].model).toBe(state.registry.getModel("item"));
      expect(partial[ENTITY_META].modelName).toBe("item");
      expect(partial[ENTITY_META].original).toMatchObject({ name: "a", price: "3.00" });
    }));

  it("doc[ENTITY_META] is the same object on every read and keeps what code adds to it, as in 0.2.0", () =>
    run(async (db) => {
      useGlobal(db);
      const Item = defineItem();
      await syncModels();
      await Item.create({ name: "a" });
      const doc = await Item.findOne({ name: "a" });
      expect(doc[ENTITY_META]).toBe(doc[ENTITY_META]);
      doc[ENTITY_META].loadedBy = "admin-panel";
      expect(doc[ENTITY_META].loadedBy).toBe("admin-panel");
      doc.name = "b";
      await doc.save(); // saving keeps it too
      expect(doc[ENTITY_META].loadedBy).toBe("admin-panel");
      expect({ ...doc }[ENTITY_META]).toBeUndefined();
    }));
});

describe("fast readers give exactly what each type's cast() gives", () => {
  // A model with one field per built-in type that has a fast reader.
  const model = {
    name: "probe",
    tableName: "probe",
    fields: {
      c: { type: "char" },
      t: { type: "text" },
      i: { type: "integer" },
      f: { type: "float" },
      b: { type: "boolean" },
      d: { type: "datetime" },
      j: { type: "json" },
    },
    columns: { c: "c", t: "t", i: "i", f: "f", b: "b", d: "d", j: "j" },
    computed: {},
    relations: {},
  };
  const cast = (name, value) => defaultFieldTypeRegistry.get(model.fields[name].type).cast(model.fields[name], value);
  const read = (name, value, options = { dialect: "sqlite" }) => fromRows(model, { columns: [name], rows: [[value]] }, defaultFieldTypeRegistry, options)[0][name];

  const cases = [
    ["c", ["abc", 12, true, ""]],
    ["t", ["abc", 12, false]],
    ["i", [7, -3, "42", " 5 ", true, 0]],
    ["f", [1.5, 7, "2.25", -0]],
    ["b", [1, 0, true, false, "true", "no", " Yes "]],
    ["d", [0, 1700000000000, new Date(5), "2024-01-02T03:04:05Z", "2024-01-02"]],
  ];
  for (const [name, values] of cases) {
    it(`${model.fields[name].type}: same values`, () => {
      for (const value of values) {
        const expected = cast(name, value);
        const actual = read(name, value);
        if (expected instanceof Date) expect(actual.getTime()).toBe(expected.getTime());
        else expect(actual).toEqual(expected);
      }
    });
  }

  it("the same errors for values the type refuses", () => {
    for (const [name, value] of [["i", 1.5], ["i", "x"], ["f", Infinity], ["b", 2], ["b", "maybe"], ["d", "not a date"], ["d", NaN], ["c", {}]]) {
      let expected;
      try {
        cast(name, value);
      } catch (error) {
        expected = error;
      }
      expect(expected, `${name} ${String(value)}`).toBeDefined();
      expect(() => read(name, value)).toThrow(expected.message);
    }
  });

  it("json: JSON text is parsed on SQLite; on Postgres a string is a JSON string scalar", () => {
    expect(read("j", '{"a":[1,2]}')).toEqual({ a: [1, 2] });
    expect(read("j", '"hello"')).toBe("hello");
    expect(read("j", "hello", { dialect: "postgres", jsonParsed: true })).toBe("hello");
    expect(read("j", { a: 1 }, { dialect: "postgres", jsonParsed: true })).toEqual({ a: 1 });
  });
});
