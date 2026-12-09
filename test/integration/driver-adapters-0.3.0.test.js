import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels, getConnection } from "../../src/index.js";
import { __resetGlobalStateForTests, state } from "../../src/global/state.js";
import { driverFor } from "../../src/driver/index.js";
import { fromRows } from "../../src/crud/row-mapping.js";
import { dialectOfClient } from "../../src/fields/storage.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/**
 * 0.3.0: each driver adapter (src/driver/) returns one shape - `{ columns, rows }` with each row an
 * array, or `{ count }` - and fromRows() reads it into exactly the records it reads from the object
 * rows Knex returns.
 */
describe.each(eachIsolatedDialect())("driver adapters - $name", ({ name: dialect, run }) => {
  async function withConnection(db, fn) {
    const connection = await db.client.acquireConnection();
    try {
      return await fn(connection);
    } finally {
      db.client.releaseConnection(connection);
    }
  }
  const settingsFor = (driver) => ({ dialect, driver, named: false, ...driver.createState({}) });
  const p = (i) => (dialect === "postgres" ? `$${i}` : "?");

  it("return rows as arrays with their column names, and a count for updates and deletes", () =>
    run(async (db) => {
      await db.schema.createTable("thing", (t) => {
        t.increments("id");
        t.string("name");
        t.integer("size");
      });
      await db("thing").insert([{ name: "a", size: 1 }, { name: "b", size: 2 }]);
      const driver = driverFor(dialect);
      const settings = settingsFor(driver);
      await withConnection(db, async (connection) => {
        const select = await driver.run(connection, `select "name", "size" from "thing" where "size" >= ${p(1)} order by "id"`, [1], { settings, method: "select" });
        expect(select).toEqual({ columns: ["name", "size"], rows: [["a", 1], ["b", 2]] });
        const inserted = await driver.run(connection, `insert into "thing" ("name", "size") values (${p(1)}, ${p(2)}) returning "id", "name"`, ["c", 3], { settings, method: "insert" });
        expect(inserted.columns).toEqual(["id", "name"]);
        expect(inserted.rows).toEqual([[3, "c"]]);
        const updated = await driver.run(connection, `update "thing" set "size" = 0 where "size" > ${p(1)}`, [1], { settings, method: "update" });
        expect(updated).toEqual({ count: 2 });
        const deleted = await driver.run(connection, `delete from "thing" where "size" = ${p(1)}`, [0], { settings, method: "del" });
        expect(deleted).toEqual({ count: 2 });
      });
    }));

  it("fromRows() builds the same records from an adapter's array rows as from Knex's object rows", () =>
    run(async (db) => {
      __resetGlobalStateForTests();
      connect(db);
      const Item = createModel("item", {
        fields: {
          id: { type: "integer" },
          name: { type: "char" },
          active: { type: "boolean" },
          price: { type: "decimal", precision: 10, scale: 2 },
          meta: { type: "json" },
          on: { type: "date" },
          at: { type: "datetime" },
          nothing: { type: "char" },
        },
      });
      await syncModels();
      await Item.createMany([
        { name: "a", active: true, price: "1.50", meta: { x: [1, 2] }, on: "2024-02-29", at: new Date("2024-01-02T03:04:05.678Z") },
        { name: "b", active: false, price: "-0.01", meta: "text", on: null, at: null },
      ]);
      const model = state.registry.getModel("item");
      const conn = getConnection();
      const options = { jsonParsed: dialect === "postgres", dialect: dialectOfClient(conn.client) };
      const columns = Object.values(model.columns);
      const sql = `select ${columns.map((c) => `"${c}"`).join(", ")} from "item" order by "id"`;
      const driver = driverFor(dialect);
      const arrays = await withConnection(conn, (connection) => driver.run(connection, sql, [], { settings: settingsFor(driver), method: "select" }));
      const objects = await conn("item").select(columns).orderBy("id");
      const fromArrays = fromRows(model, arrays, undefined, options);
      expect(fromArrays).toEqual(fromRows(model, objects, undefined, options));
      expect(fromArrays[0]).toMatchObject({ name: "a", active: true, price: "1.50", meta: { x: [1, 2] }, on: "2024-02-29" });
      expect(fromArrays[0].at.toISOString()).toBe("2024-01-02T03:04:05.678Z");
      expect(fromArrays[1]).toMatchObject({ active: false, price: "-0.01", meta: "text", on: null, at: null, nothing: null });
    }));
});
