import { describe, it, expect } from "vitest";
import { connect, createModel, defineMixin, syncModels, transaction } from "../../src/global/index.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { ValidationError } from "../../src/crud/errors.js";
import { Value } from "../../src/crud/value.js";
import { listIndexNames } from "../../src/schema/introspect-indexes.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/** 0.2.0 data-integrity features: multi-field constraints, upsert, atomic updates, row locks. */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};
const range = (n) => Array.from({ length: n }, (_, i) => i);

describe.each(eachIsolatedDialect())("0.2.0 data integrity - $name", ({ name: dialect, run }) => {
  const Member = (hooks) =>
    createModel("member", {
      fields: { id: { type: "integer" }, orgId: { type: "integer", required: true }, email: { type: "char", required: true }, name: { type: "char" }, visits: { type: "integer", default: 0 } },
      constraints: { unique: [["orgId", "email"]], index: [["orgId", "name"]] },
      hooks,
    });

  describe("multi-field constraints", () => {
    it("are created with the table, enforced by the database, and added to an existing table by sync()", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        expect([...(await listIndexNames(db, "member"))]).toEqual(expect.arrayContaining(["member_org_id_email_unique", "member_org_id_name_index"]));
        await M.create({ orgId: 1, email: "a@x" });
        await M.create({ orgId: 2, email: "a@x" }); // same email, another org: fine
        await expect(M.create({ orgId: 1, email: "a@x" })).rejects.toThrow();

        // An existing table without them: sync() adds the missing ones.
        useGlobal(db);
        createModel("note", { fields: { id: { type: "integer" }, a: { type: "char" }, b: { type: "char" } } });
        await syncModels();
        useGlobal(db);
        createModel("note", { fields: { id: { type: "integer" }, a: { type: "char" }, b: { type: "char" } }, constraints: { unique: [["a", "b"]] } });
        const result = await syncModels();
        expect(result.constraintsAdded).toEqual(["note_a_b_unique"]);
      }));

    it("come through mixins, and are checked at definition time", () =>
      run(async (db) => {
        useGlobal(db);
        defineMixin("scoped", { fields: { tenantId: { type: "integer" }, slug: { type: "char" } }, constraints: { unique: [["tenantId", "slug"]] } });
        createModel("page", { mixins: ["scoped"], fields: { id: { type: "integer" }, title: { type: "char" } } });
        await syncModels();
        expect(await listIndexNames(db, "page")).toContain("page_tenant_id_slug_unique");
        expect(() => createModel("bad", { fields: { id: { type: "integer" } }, constraints: { unique: [["nope"]] } })).toThrow(/not a stored field/);
      }));
  });

  describe("upsert", () => {
    it("inserts or updates by a unique key, in one statement; returns documents in input order", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        await M.create({ orgId: 1, email: "a@x", name: "Ann", visits: 5 });
        const sqls = [];
        db.on("query", (q) => sqls.push(q.sql));
        const result = await M.upsertMany(
          [
            { orgId: 1, email: "b@x", name: "Bob" },
            { orgId: 1, email: "a@x", name: "Ann B." },
          ],
          { conflict: ["orgId", "email"] }
        );
        db.removeAllListeners("query");
        expect(result.map((m) => [m.email, m.name])).toEqual([["b@x", "Bob"], ["a@x", "Ann B."]]);
        expect(sqls.filter((s) => /^\s*insert/i.test(s))).toHaveLength(1);
        const ann = await M.findOne({ email: "a@x" });
        expect([ann.name, ann.visits]).toEqual(["Ann B.", 5]); // a default for an omitted field doesn't overwrite
        expect(await M.count()).toBe(2);
      }));

    it("`update` picks the overwritten fields; `update: false` inserts only if missing", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        const first = await M.create({ orgId: 1, email: "a@x", name: "Ann", visits: 1 });
        await M.upsert({ orgId: 1, email: "a@x", name: "ignored", visits: 9 }, { conflict: ["orgId", "email"], update: ["visits"] });
        expect(await M.findOne({ email: "a@x" })).toMatchObject({ name: "Ann", visits: 9 });
        const kept = await M.upsert({ orgId: 1, email: "a@x", name: "nope" }, { conflict: ["orgId", "email"], update: false });
        expect([kept.id, kept.name]).toEqual([first.id, "Ann"]); // the existing row, untouched
        expect(await M.count()).toBe(1);
      }));

    it("runs beforeSave, then afterCreate or afterUpdate for what really happened", () =>
      run(async (db) => {
        useGlobal(db);
        const seen = [];
        const M = Member({
          beforeSave: (rec, ctx) => seen.push(["beforeSave", ctx.event, ctx.isNew]),
          afterCreate: (rec, ctx) => seen.push(["afterCreate", rec.email, ctx.isNew]),
          afterUpdate: (rec, ctx) => seen.push(["afterUpdate", rec.email, Object.keys(ctx.changes)]),
        });
        await syncModels();
        await M.create({ orgId: 1, email: "old@x" });
        seen.length = 0;
        await M.upsertMany([{ orgId: 1, email: "old@x", name: "o" }, { orgId: 1, email: "new@x", name: "n" }], { conflict: ["orgId", "email"] });
        expect(seen).toEqual([
          ["beforeSave", "upsert", undefined],
          ["beforeSave", "upsert", undefined],
          ["afterUpdate", "old@x", ["name"]],
          ["afterCreate", "new@x", true],
        ]);
      }));

    it("refuses a conflict that isn't a unique key, and the same key twice in one call", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        await expect(M.upsert({ orgId: 1, email: "a@x" }, { conflict: ["email"] })).rejects.toThrow(/isn't a unique key/);
        await expect(M.upsert({ orgId: 1, email: "a@x" }, {})).rejects.toThrow(/needs `conflict`/);
        await expect(M.upsertMany([{ orgId: 1, email: "a@x" }, { orgId: 1, email: "a@x" }], { conflict: ["orgId", "email"] })).rejects.toBeInstanceOf(ValidationError);
        expect(await M.count()).toBe(0);
      }));

    it("concurrent upserts of the same key never fail and leave one row", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        const results = await Promise.allSettled(range(8).map((i) => M.upsert({ orgId: 1, email: "race@x", name: `n${i}` }, { conflict: ["orgId", "email"] })));
        expect(results.filter((r) => r.status === "rejected")).toEqual([]);
        expect(await M.count()).toBe(1);
      }));
  });

  describe("atomic updates", () => {
    it("Value.increment / decrement apply at the database: concurrent increments never lose an update", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        const Wallet = createModel("wallet", { fields: { id: { type: "integer" }, balance: { type: "decimal", scale: 2 } } });
        await syncModels();
        const m = await M.create({ orgId: 1, email: "a@x" });
        await Promise.all(range(25).map(() => M.updateMany({ id: m.id }, { visits: Value.increment() })));
        await M.updateMany({ id: m.id }, { visits: Value.decrement(5), name: "counted" });
        expect(await M.findOne({ id: m.id })).toMatchObject({ visits: 20, name: "counted" });

        const w = await Wallet.create({ balance: "10.00" });
        await Promise.all(range(10).map(() => Wallet.updateMany({ id: w.id }, { balance: Value.increment("0.10") })));
        await Wallet.updateMany({ id: w.id }, { balance: Value.decrement(0.05) });
        expect((await Wallet.findOne({ id: w.id })).balance).toBe("10.95");

        await expect(M.updateMany({ id: m.id }, { email: Value.increment() })).rejects.toThrow(/integer, float or decimal/);
      }));
  });

  describe("row locks", () => {
    it("`lock` is refused outside a transaction", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        await expect(M.find({}, { lock: "update" })).rejects.toThrow(/inside a transaction/);
        await transaction(() => M.find({}, { lock: "update" })); // fine inside one
      }));

    it.runIf(dialect === "postgres")("lock: 'update' makes a check-then-write safe; skipLocked takes the next free row", () =>
      run(async (db) => {
        useGlobal(db);
        const M = Member();
        await syncModels();
        await M.createMany([{ orgId: 1, email: "a@x", visits: 1 }, { orgId: 1, email: "b@x", visits: 1 }]);

        // Two "withdrawals" that each read, check and write: with the lock they serialize.
        const withdraw = () =>
          transaction(async () => {
            const [row] = await M.find({ email: "a@x" }, { lock: "update" });
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (row.visits < 1) return "refused";
            row.visits -= 1;
            await row.save();
            return "done";
          });
        expect((await Promise.all([withdraw(), withdraw()])).sort()).toEqual(["done", "refused"]);
        expect((await M.findOne({ email: "a@x" })).visits).toBe(0);

        // A job queue: while one transaction holds a@x, another skips it.
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        const holder = transaction(async () => {
          await M.find({ email: "a@x" }, { lock: "update" });
          await gate;
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        const next = await transaction(() => M.find({}, { lock: "update", skipLocked: true, orderBy: "email" }));
        release();
        await holder;
        expect(next.map((m) => m.email)).toEqual(["b@x"]);
      }));
  });
});
