import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels } from "../../src/global/index.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { ValidationError } from "../../src/crud/errors.js";
import { defineField } from "../../src/fields/define-field.js";
import { castValue } from "../../src/fields/cast-value.js";
import { fieldToJsonSchema } from "../../src/dto/field-schema.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/** 0.2.0 field types: decimal (new), float as an 8-byte double, json as jsonb, Date -> UTC day. */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};
const columnType = async (db, dialect, table, column) =>
  dialect === "sqlite"
    ? (await db.raw(`select type from pragma_table_info(?) where name = ?`, [table, column]))[0].type
    : (await db("information_schema.columns").where({ table_name: table, column_name: column }).first("data_type")).data_type;

describe("decimal casting (unit)", () => {
  const price = defineField({ type: "decimal", precision: 12, scale: 2 });
  it("strings are exact; numbers are rounded half away from zero; bigints are whole", () => {
    expect(castValue(price, "12.5")).toBe("12.50");
    expect(castValue(price, " -0.05 ")).toBe("-0.05");
    expect(castValue(price, "-0.00")).toBe("0.00");
    expect(castValue(price, "007")).toBe("7.00");
    expect(castValue(price, "12.500")).toBe("12.50"); // trailing zeros aren't extra precision
    expect(castValue(price, 0.1 + 0.2)).toBe("0.30");
    expect(castValue(price, 1.005)).toBe("1.01");
    expect(castValue(price, -2.675)).toBe("-2.68");
    expect(castValue(price, 1e-7)).toBe("0.00");
    expect(castValue(price, 12n)).toBe("12.00");
    expect(() => castValue(price, "12.345")).toThrow(/more than 2 decimal places/);
    expect(() => castValue(price, "abc")).toThrow(/cannot cast/);
    expect(() => castValue(price, Number.NaN)).toThrow(/cannot cast/);
    expect(castValue(defineField({ type: "decimal", scale: 0 }), "42")).toBe("42");
  });

  it("rejects a precision SQLite can't keep exactly, and a scale beyond it", () => {
    expect(() => defineField({ type: "decimal", precision: 16 })).toThrow(/precision/);
    expect(() => defineField({ type: "decimal", precision: 4, scale: 5 })).toThrow(/scale/);
  });

  it("DTO schema: a string with exactly `scale` places", () => {
    expect(fieldToJsonSchema(price)).toEqual({ type: "string", pattern: "^-?\\d+\\.\\d{2}$" });
  });
});

describe.each(eachIsolatedDialect())("0.2.0 field types - $name", ({ name: dialect, run }) => {
  const Product = () =>
    createModel("product", {
      fields: {
        id: { type: "integer" },
        name: { type: "char" },
        price: { type: "decimal", precision: 12, scale: 2, min: "0.00" },
        weight: { type: "float" },
        meta: { type: "json" },
        released: { type: "date" },
      },
    });

  it("decimal: exact round trips, stored as numeric (Postgres) or a scaled integer (SQLite)", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      const created = await P.createMany([{ name: "a", price: "1234.50" }, { name: "b", price: 0.1 + 0.2 }, { name: "c", price: "9999999999.99" }]);
      expect(created.map((p) => p.price)).toEqual(["1234.50", "0.30", "9999999999.99"]);
      expect((await P.find({}, { orderBy: "id" })).map((p) => p.price)).toEqual(["1234.50", "0.30", "9999999999.99"]);
      if (dialect === "sqlite") {
        expect(await db("product").orderBy("id").pluck("price")).toEqual([123450, 30, 999999999999]);
        expect(await columnType(db, dialect, "product", "price")).toMatch(/int/i);
      } else {
        expect(await columnType(db, dialect, "product", "price")).toBe("numeric");
      }
    }));

  it("decimal: validation - too many digits, too many places, below min", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      for (const price of ["12345678901.00", "1.234", "-1.00"]) {
        await expect(P.create({ name: "x", price })).rejects.toBeInstanceOf(ValidationError);
      }
      expect(await P.count()).toBe(0);
    }));

  it("decimal: filters, sorting, saves and updateMany compare as numbers, not text", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.createMany(["9.99", "10.00", "100.50", "2.05"].map((price, i) => ({ name: `p${i}`, price })));
      expect((await P.find({}, { orderBy: "price" })).map((p) => p.price)).toEqual(["2.05", "9.99", "10.00", "100.50"]);
      expect((await P.find([["price", ">", "9.99"]], { orderBy: "price" })).map((p) => p.price)).toEqual(["10.00", "100.50"]);
      expect((await P.find([["price", "in", ["2.05", 10]]], { orderBy: "price" })).map((p) => p.price)).toEqual(["2.05", "10.00"]);
      expect((await P.find({ price: "100.5" })).map((p) => p.name)).toEqual(["p2"]);

      const cheap = await P.findOne({ price: "2.05" });
      cheap.price = "3.10";
      await cheap.save();
      expect(await P.updateMany({ price: "9.99" }, { price: "8.75" })).toBe(1);
      expect((await P.find({}, { orderBy: "price" })).map((p) => p.price)).toEqual(["3.10", "8.75", "10.00", "100.50"]);
    }));

  it("decimal: sum/min/max are exact decimal strings, avg a number, HAVING compares exactly", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.createMany(Array.from({ length: 10 }, (_, i) => ({ name: i < 5 ? "a" : "b", price: i < 5 ? "0.10" : "0.20" })));
      const [total] = await P.aggregate({}, { aggregates: { sum: { sum: "price" }, min: { min: "price" }, max: { max: "price" }, avg: { avg: "price" } } });
      expect(total).toEqual({ sum: "1.50", min: "0.10", max: "0.20", avg: expect.closeTo(0.15, 10) });
      const groups = await P.aggregate({}, { groupBy: ["name"], aggregates: { sum: { sum: "price" } }, orderBy: "name" });
      expect(groups).toEqual([{ name: "a", sum: "0.50" }, { name: "b", sum: "1.00" }]);
      // An aggregate's name in the filter becomes a HAVING condition.
      const big = await P.aggregate([["sum", ">=", "1.00"]], { groupBy: ["name"], aggregates: { sum: { sum: "price" } } });
      expect(big.map((g) => g.name)).toEqual(["b"]);
      const byPrice = await P.aggregate({}, { groupBy: ["price"], aggregates: { n: "count" }, orderBy: "price" });
      expect(byPrice).toEqual([{ price: "0.10", n: 5 }, { price: "0.20", n: 5 }]);
    }));

  it("float is an 8-byte double on both databases (Postgres `real` rounded to ~7 digits before)", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.create({ name: "x", weight: 123456.789 });
      expect((await P.findOne({ name: "x" })).weight).toBe(123456.789);
      if (dialect === "postgres") expect(await columnType(db, dialect, "product", "weight")).toBe("double precision");
    }));

  it("json is jsonb on Postgres: equality filters work there", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.createMany([{ name: "x", meta: { color: "red", sizes: [1, 2] } }, { name: "y", meta: { color: "blue" } }]);
      expect((await P.findOne({ name: "x" })).meta).toEqual({ color: "red", sizes: [1, 2] });
      if (dialect === "postgres") {
        expect(await columnType(db, dialect, "product", "meta")).toBe("jsonb");
        expect((await P.find({ meta: { sizes: [1, 2], color: "red" } })).map((p) => p.name)).toEqual(["x"]);
      }
    }));

  it("a date picker's Date (local midnight) is stored as that day and found by it, in any time zone", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.create({ name: "picked", released: new Date(2024, 0, 1) }); // Tokyo: 2023-12-31T15:00Z
      await P.create({ name: "offset", released: "2024-01-01T22:00:00-05:00" });
      expect((await P.find({ released: "2024-01-01" }, { orderBy: "id" })).map((p) => [p.name, p.released])).toEqual([
        ["picked", "2024-01-01"],
        ["offset", "2024-01-01"],
      ]);
    }));

  it("any other Date means its UTC day, on every server; stored days read back unchanged", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      // 00:30 in Nairobi is 21:30 UTC the day before: the UTC day is stored, whatever process.env.TZ is.
      await P.createMany([
        { name: "utc", released: new Date("2024-03-01T00:00:00Z") },
        { name: "east", released: new Date("2024-03-01T00:30:00+03:00") },
        { name: "text", released: "2024-03-01" },
      ]);
      const days = Object.fromEntries((await P.find()).map((p) => [p.name, p.released]));
      expect(days).toEqual({ utc: "2024-03-01", east: "2024-02-29", text: "2024-03-01" });
      expect((await P.find({ released: "2024-03-01" })).map((p) => p.name).sort()).toEqual(["text", "utc"]);
    }));

  it("a Date as a static default becomes a real column DEFAULT (raw inserts get it too)", () =>
    run(async (db) => {
      useGlobal(db);
      const E = createModel("ev", {
        fields: {
          id: { type: "integer" },
          day: { type: "date", default: new Date(2024, 5, 1) },
          at: { type: "datetime", default: new Date("2024-06-01T10:00:00Z") },
          n: { type: "integer" },
        },
      });
      await syncModels(); // Postgres refused the DEFAULT before ("time zone gmt+0300 not recognized")
      await E.create({ id: 1 });
      await db("ev").insert({ id: 2, n: 1 }); // only the database's DEFAULT applies
      const rows = (await E.find({}, { orderBy: "id" })).map((e) => [e.day, e.at.toISOString()]);
      expect(rows).toEqual([
        ["2024-06-01", "2024-06-01T10:00:00.000Z"],
        ["2024-06-01", "2024-06-01T10:00:00.000Z"],
      ]);
    }));

  it("date filters accept the day as a string, a Date, epoch ms or ISO text, and refuse anything else", () =>
    run(async (db) => {
      useGlobal(db);
      const P = Product();
      await syncModels();
      await P.createMany([{ name: "a", released: "2024-01-05" }, { name: "b", released: "2024-01-15" }]);
      const names = async (value) => (await P.find({ released: value })).map((p) => p.name);
      for (const value of ["2024-01-15", "2024-1-15", new Date(2024, 0, 15), new Date("2024-01-15"), Date.UTC(2024, 0, 15), "2024-01-15T22:00:00-05:00"]) {
        expect(await names(value)).toEqual(["b"]);
      }
      await expect(P.find({ released: "15/01/2024" })).rejects.toThrow(/cannot cast/);
    }));
});

