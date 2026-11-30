import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { ModelRegistry } from "../../src/models/registry.js";
import { sync } from "../../src/schema/sync.js";
import { diffSchema } from "../../src/migrations/diff.js";
import { describePlan } from "../../src/migrations/describe.js";
import { generateMigration } from "../../src/migrations/generate.js";
import { MigrationSafetyError } from "../../src/migrations/errors.js";
import { generateMigrationFile, migrateUp, migrateDown } from "../../src/migrations/runner.js";
import { listIndexNames } from "../../src/schema/introspect-indexes.js";
import { splitTopLevel } from "../../src/schema/alter-column.js";
import { META_MODELS_TABLE } from "../../src/meta/reserved-tables.js";

/** 0.2.0: migrations see column option changes and model constraints, not only adds/drops/renames. */
const registryOf = (...models) => {
  const registry = new ModelRegistry();
  for (const model of models) registry.define(model);
  return registry;
};
const account = (fields = {}, constraints) => ({
  name: "account",
  fields: {
    id: { type: "integer" },
    email: { type: "char", maxLength: 100 },
    status: { type: "enum", values: ["active", "closed"] },
    orgId: { type: "integer" },
    ...fields,
  },
  ...(constraints ? { constraints } : {}),
});
const tag = () => ({
  name: "tag",
  fields: { id: { type: "integer" }, orgId: { type: "integer" }, name: { type: "char" } },
  constraints: { unique: [["orgId", "name"]] },
});
const member = () => ({
  name: "member",
  fields: { id: { type: "integer" }, accountId: { type: "integer" } },
  relations: { account: { type: "belongsTo", model: "account", foreignKey: "accountId", onDelete: "cascade" } },
});

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "orm-migrations-020-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const refused = (promise) => promise.then(() => null, (error) => error);

describe("splitTopLevel (unit)", () => {
  it("splits at top-level commas only", () => {
    expect(splitTopLevel("`a` integer, `b` text check (`b` in ('x', 'y,z')), primary key (`a`, `b`)")).toEqual([
      "`a` integer",
      "`b` text check (`b` in ('x', 'y,z'))",
      "primary key (`a`, `b`)",
    ]);
  });
});

describe.each(eachIsolatedDialect())("0.2.0 migrations - $name", ({ run }) => {
  it("option changes: detected, described, applied in place, reversible, and nothing left afterwards", () =>
    run((db) =>
      withDir(async (dir) => {
        await sync(db, registryOf(account(), member()));
        await db("account").insert([{ id: 1, email: "a@x", status: "active" }, { id: 2, email: "b@x", status: null }]);
        await db("member").insert({ id: 1, account_id: 1 });

        const next = registryOf(
          account({
            email: { type: "char", maxLength: 200, unique: true },
            status: { type: "enum", values: ["active", "closed", "suspended"], required: true, default: "active" },
            orgId: { type: "integer", index: true },
          }),
          member()
        );
        const plan = await diffSchema(db, next);
        expect(plan.fieldChanges.account.optionChanges.map((c) => [c.fieldName, c.changes])).toEqual([
          ["email", ["unique", "maxLength"]],
          ["orgId", ["index"]],
          ["status", ["required", "default", "values"]],
        ]);
        expect(describePlan(plan)).toEqual([
          '[check]       account: field "email" now unique, maxLength 100 -> 200 - checked against existing rows; fails (and rolls back) if some don\'t fit',
          '[safe]        account: field "orgId" indexed',
          '[safe]        account: field "status" now required (existing NULLs set to "active"), default "active", allows "suspended"',
        ]);

        const generated = await generateMigrationFile(db, next, { dir });
        expect(await readFile(generated.file, "utf8")).toMatch(/await alterColumn\(db, "account", "status"/);
        await migrateUp(db, { dir });

        expect(await db("account").orderBy("id").pluck("status")).toEqual(["active", "active"]); // NULL filled
        await db("account").insert({ id: 3, email: "c@x", status: "suspended" }); // new value allowed
        expect((await refused(db("account").insert({ id: 4, email: "a@x", status: "active" })))?.message).toMatch(/unique|duplicate/i);
        expect((await refused(db("account").insert({ id: 5, email: "e@x", status: null })))?.message).toMatch(/null/i);
        expect([...(await listIndexNames(db, "account"))]).toContain("account_org_id_index");
        expect(Number((await db("member").count({ n: "*" }).first()).n)).toBe(1); // a SQLite rebuild never cascades

        expect(Object.keys((await diffSchema(db, next)).fieldChanges)).toEqual([]); // recorded state = models

        await db("account").where({ id: 3 }).delete();
        await migrateDown(db, { dir });
        await db("account").insert({ id: 6, email: "a@x", status: null }); // back to optional, not unique
        expect([...(await listIndexNames(db, "account"))]).not.toContain("account_org_id_index");
        expect(Object.keys((await diffSchema(db, registryOf(account(), member()))).fieldChanges)).toEqual([]);
      })
    ));

  it("a change existing rows break fails and rolls back the whole migration", () =>
    run((db) =>
      withDir(async (dir) => {
        await sync(db, registryOf(account()));
        await db("account").insert([{ id: 1, email: "a@x", status: "closed" }, { id: 2, email: "a@x", status: "active" }]);
        const next = registryOf(account({ email: { type: "char", maxLength: 100, unique: true, required: true }, status: { type: "enum", values: ["active"] } }));
        expect(describePlan(await diffSchema(db, next)).every((line) => line.startsWith("[check]"))).toBe(true);
        await generateMigrationFile(db, next, { dir });
        expect(await refused(migrateUp(db, { dir }))).toBeInstanceOf(Error);
        expect(await db("account").count({ n: "*" }).first().then((r) => Number(r.n))).toBe(2);
        await db("account").insert({ id: 3, email: null, status: "closed" }); // nothing changed
      })
    ));

  it("model constraints: added, dropped, created with new tables and recorded in _meta_models", () =>
    run((db) =>
      withDir(async (dir) => {
        await sync(db, registryOf(account()));
        const withConstraints = registryOf(account({}, { unique: [["orgId", "email"]], index: [["status", "orgId"]] }), tag());
        const plan = await diffSchema(db, withConstraints);
        expect(plan.fieldChanges.account.addConstraints.map((c) => c.name)).toEqual(["account_org_id_email_unique", "account_status_org_id_index"]);
        expect(describePlan(plan)).toContain('[check]       account: add unique (orgId, email) "account_org_id_email_unique" - fails (and rolls back) if existing rows have duplicates');

        await generateMigrationFile(db, withConstraints, { dir, name: "add_constraints" });
        await migrateUp(db, { dir });
        expect([...(await listIndexNames(db, "account"))]).toEqual(expect.arrayContaining(["account_org_id_email_unique", "account_status_org_id_index"]));
        expect([...(await listIndexNames(db, "tag"))]).toContain("tag_org_id_name_unique"); // new table: created with it
        const stored = JSON.parse((await db(META_MODELS_TABLE).where({ name: "account" }).first()).constraints);
        expect(stored.map((c) => c.kind)).toEqual(["unique", "index"]);
        expect(Object.keys((await diffSchema(db, withConstraints)).fieldChanges)).toEqual([]);

        // Dropping one: generated as a drop, and down() puts it back.
        const fewer = registryOf(account({}, { unique: [["orgId", "email"]] }), tag());
        expect((await diffSchema(db, fewer)).fieldChanges.account.dropConstraints.map((c) => c.name)).toEqual(["account_status_org_id_index"]);
        await generateMigrationFile(db, fewer, { dir, name: "drop_index" });
        await migrateUp(db, { dir });
        expect([...(await listIndexNames(db, "account"))]).not.toContain("account_status_org_id_index");
        await migrateDown(db, { dir });
        expect([...(await listIndexNames(db, "account"))]).toContain("account_status_org_id_index");
      })
    ));

  it("the in-memory generateMigration() applies the same changes", () =>
    run(async (db) => {
      await sync(db, registryOf(account()));
      const next = registryOf(account({ status: { type: "enum", values: ["active", "closed", "new"] } }, { unique: [["orgId", "email"]] }));
      const migration = generateMigration(await diffSchema(db, next), next);
      await migration.up(db);
      await db("account").insert({ id: 1, email: "a@x", status: "new", org_id: 1 });
      expect(await refused(db("account").insert({ id: 2, email: "a@x", status: "new", org_id: 1 }))).toBeInstanceOf(Error);
      await db("account").delete();
      await migration.down(db);
      expect(await refused(db("account").insert({ id: 3, email: "c@x", status: "new" }))).toBeInstanceOf(Error); // "new" not allowed again
    }));

  it("a decimal's precision or scale is a manual type change", () =>
    run(async (db) => {
      await sync(db, registryOf(account({ balance: { type: "decimal", precision: 12, scale: 2 } })));
      const plan = await diffSchema(db, registryOf(account({ balance: { type: "decimal", precision: 12, scale: 4 } })));
      expect(plan.fieldChanges.account.typeChanges).toEqual([{ fieldName: "balance", from: "decimal(12,2)", to: "decimal(12,4)" }]);
      expect(() => generateMigration(plan, registryOf(account({ balance: { type: "decimal", precision: 12, scale: 4 } })))).toThrow(MigrationSafetyError);
    }));

  it("meta tables from 0.1.x get the constraints column, and their models read as having none", () =>
    run(async (db) => {
      await sync(db, registryOf(account()));
      await db.schema.alterTable(META_MODELS_TABLE, (table) => table.dropColumn("constraints")); // as 0.1.x left it
      const next = registryOf(account({}, { unique: [["orgId", "email"]] }));
      await sync(db, next); // ensureMetaTables adds the column back, sync records the constraint
      expect(JSON.parse((await db(META_MODELS_TABLE).where({ name: "account" }).first()).constraints)).toHaveLength(1);
      expect(Object.keys((await diffSchema(db, next)).fieldChanges)).toEqual([]);
    }));
});
