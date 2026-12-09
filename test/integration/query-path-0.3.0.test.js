import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels, transaction, getConnection, detectNPlusOne } from "../../src/index.js";
import { createClient } from "../../src/client/create-client.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 0.3.0: on SQLite the direct SQL path runs a statement on the connection without going through
 * the pool when nobody holds it (sqliteConnectionNow()). A query from one async flow must still
 * never run inside another flow's open transaction.
 */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(eachIsolatedDialect())("queries from other flows stay out of a transaction - $name", ({ run }) => {
  it("while one flow's transaction is open, another flow's reads and writes wait, then run outside it", () =>
    run(async (db) => {
      useGlobal(db);
      const Note = createModel("note", { fields: { id: { type: "integer" }, text: { type: "char" } } });
      await syncModels();

      let inTransaction;
      const opened = new Promise((resolve) => (inTransaction = resolve));
      const flowA = transaction(async () => {
        await Note.create({ text: "uncommitted" });
        inTransaction();
        await sleep(40);
        throw new Error("roll back");
      }).catch((error) => error.message);

      const flowB = (async () => {
        await opened;
        const seen = (await Note.find({})).map((n) => n.text);
        await Note.create({ text: "outside" });
        const one = await Note.findOne({ text: "uncommitted" });
        return { seen, one };
      })();

      const [aResult, bResult] = await Promise.all([flowA, flowB]);
      expect(aResult).toBe("roll back");
      expect(bResult.seen).not.toContain("uncommitted");
      expect(bResult.one).toBeNull();
      expect((await Note.find({}, { orderBy: "id" })).map((n) => n.text)).toEqual(["outside"]);
    }));

  it("many concurrent flows, some in transactions that roll back: only committed work remains", () =>
    run(async (db) => {
      useGlobal(db);
      const Note = createModel("note", { fields: { id: { type: "integer" }, text: { type: "char" } } });
      await syncModels();
      const flows = Array.from({ length: 20 }, (_, i) =>
        i % 3 === 0
          ? transaction(async () => {
              await Note.create({ text: `rolled-${i}` });
              await sleep(1);
              await Note.find({});
              throw new Error("undo");
            }).catch(() => {})
          : (async () => {
              await sleep(i % 4);
              await Note.create({ text: `kept-${i}` });
              await Note.findOne({ text: `kept-${i}` });
            })()
      );
      await Promise.all(flows);
      const texts = (await Note.find({})).map((n) => n.text).sort();
      expect(texts).toEqual(Array.from({ length: 20 }, (_, i) => i).filter((i) => i % 3 !== 0).map((i) => `kept-${i}`).sort());
    }));

  it("the Client API: a query outside client.transaction() doesn't join it (SQLite)", () =>
    run(async () => {
      // A file database, so both flows share one database (":memory:" would be private to its connection).
      const file = path.join(os.tmpdir(), `kiri-isolation-${process.pid}-${Date.now()}.sqlite`);
      const client = createClient({ dialect: "sqlite", filename: file }, { models: [{ name: "note", fields: { id: { type: "integer" }, text: { type: "char" } } }] });
      await client.sync();
      let opened;
      const ready = new Promise((resolve) => (opened = resolve));
      const inside = client
        .transaction(async (tx) => {
          await tx.models.note.create({ text: "uncommitted" });
          opened();
          await sleep(30);
          throw new Error("undo");
        })
        .catch(() => {});
      await ready;
      expect(await client.models.note.count({})).toBe(0);
      await inside;
      expect(await client.models.note.count({})).toBe(0);
      await client.close();
      rmSync(file, { force: true });
    }));

  it("query events still reach listeners (the N+1 detector sees every direct query)", () =>
    run(async (db) => {
      useGlobal(db);
      const Note = createModel("note", { fields: { id: { type: "integer" }, text: { type: "char" } } });
      await syncModels();
      await Note.createMany(["a", "b", "c", "d", "e", "f"].map((text) => ({ text })));
      const seen = [];
      const listener = (q) => seen.push(q.sql);
      getConnection().client.on("query", listener);
      try {
        for (const id of [1, 2, 3]) await Note.findOne({ id });
      } finally {
        getConnection().client.removeListener("query", listener);
      }
      expect(seen.filter((sql) => /from [`"]note[`"]/.test(sql))).toHaveLength(3); // Knex quotes SQLite names with backticks
      const { findings } = await detectNPlusOne(async () => {
        for (const id of [1, 2, 3, 4, 5, 6]) await Note.findOne({ id }); // the default threshold is 5
      });
      expect(findings).toMatchObject([{ count: 6 }]);
    }));
});
