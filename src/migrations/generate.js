import { defaultColumnBuilderRegistry } from "../schema/default-column-builders.js";
import { buildColumn } from "../schema/build-column.js";
import { addForeignKey } from "../schema/foreign-keys.js";
import { alterColumn } from "../schema/alter-column.js";
import { dropColumns } from "../schema/columns.js";
import { addConstraint, dropConstraint } from "../models/constraints.js";
import { constraintList } from "../meta/upsert.js";
import { planMigrationForeignKeys } from "./foreign-keys-plan.js";
import { MigrationSafetyError } from "./errors.js";
import { describePlan } from "./describe.js";

/**
 * @typedef {Object} Migration
 * @property {(db: import('knex').Knex) => Promise<void>} up
 * @property {(db: import('knex').Knex) => Promise<void>} down
 * @property {string[]} summary - describePlan() output, for logging/review
 */

/**
 * Turns a `DiffPlan` (from diffSchema) into a reversible migration:
 * plain `up`/`down` async functions built from Knex's schema builder -
 * generated as code you can inspect before running, not a black box.
 *
 * The central safety rule for this phase: **destructive operations are
 * never included unless explicitly allowed**. If the plan drops a
 * model or a field, this throws `MigrationSafetyError` describing
 * exactly what's destructive, unless the caller passes
 * `{ allowDestructive: true }` - a conscious, one-time
 * acknowledgment, never a silent default.
 *
 * Field type changes are never auto-migrated at all, regardless of
 * `allowDestructive` - they differ too much across dialects and risk
 * silent truncation, so this always refuses until the caller resolves
 * them by hand.
 *
 * Reversibility is schema-level, not data-level: a dropped model or
 * field's `down` recreates the table/column shape (using the
 * descriptor Phase 4 stored in `_meta_fields.options`), but rows that
 * existed before the drop are gone - no migration tool can undo data
 * a DROP already committed. Renames (table, column, or field) are the
 * one case that's fully reversible with no data loss at all, since a
 * RENAME never touches the underlying values.
 *
 * @param {import('./diff.js').DiffPlan} plan
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {Object} [options]
 * @param {boolean} [options.allowDestructive]
 * @param {import('../schema/column-builder-registry.js').ColumnBuilderRegistry} [options.columnBuilderRegistry]
 * @returns {Migration}
 * @throws {MigrationSafetyError}
 */
export function generateMigration(plan, modelRegistry, options = {}) {
  const allowDestructive = Boolean(options.allowDestructive);
  const columnBuilderRegistry = options.columnBuilderRegistry ?? defaultColumnBuilderRegistry;

  const typeChangeLines = describeTypeChanges(plan);
  if (typeChangeLines.length > 0) {
    throw new MigrationSafetyError(
      "This migration includes field type changes, which are never auto-generated " +
        "(they differ too much across dialects and risk silent truncation or data loss). " +
        "Resolve these manually before generating a migration:\n" +
        typeChangeLines.map((l) => ` - ${l}`).join("\n")
    );
  }

  const destructiveLines = describeDestructive(plan);
  if (destructiveLines.length > 0 && !allowDestructive) {
    throw new MigrationSafetyError(
      "This migration includes destructive operations that were not explicitly allowed:\n" +
        destructiveLines.map((l) => ` - ${l}`).join("\n") +
        "\nPass { allowDestructive: true } to generateMigration() to proceed, after confirming this is intended."
    );
  }

  const keys = planMigrationForeignKeys(plan, modelRegistry);

  const up = async (db) => {
    for (const rename of plan.renameModels) {
      await db.schema.renameTable(rename.fromTable, rename.toTable);
    }

    // New tables in dependency order, each with its foreign keys inside the CREATE TABLE.
    for (const model of keys.creation.order) {
      await db.schema.createTable(model.tableName, (table) => {
        for (const [fieldName, field] of Object.entries(model.fields)) {
          buildColumn(table, model.columns[fieldName], field, columnBuilderRegistry);
        }
        for (const fk of keys.creation.inline.get(model.name)) addForeignKey(table, fk);
        for (const c of constraintList(model.constraints)) addConstraint(table, c);
      });
    }
    for (const { model, fk } of keys.creation.deferred) {
      await db.schema.alterTable(model.tableName, (table) => addForeignKey(table, fk));
    }

    for (const [modelName, changes] of Object.entries(plan.fieldChanges)) {
      const model = modelRegistry.getModel(modelName);
      if (hasColumnChanges(changes, keys.added[modelName])) await db.schema.alterTable(model.tableName, (table) => {
        for (const rename of changes.renameFields) {
          table.renameColumn(rename.fromColumn, rename.toColumn);
        }
        for (const rename of changes.columnRenames) {
          table.renameColumn(rename.fromColumn, rename.toColumn);
        }
        for (const fieldName of changes.addFields) {
          buildColumn(table, model.columns[fieldName], model.fields[fieldName], columnBuilderRegistry);
        }
        for (const fk of keys.added[modelName] ?? []) addForeignKey(table, fk);
      });
      await dropColumns(db, model.tableName, changes.dropFields.map((drop) => drop.columnName));
      await applyOptionChanges(db, model.tableName, changes, "up", columnBuilderRegistry);
    }

    for (const drop of plan.dropModels) {
      await db.schema.dropTable(drop.tableName);
    }
  };

  const down = async (db) => {
    for (const drop of [...plan.dropModels].reverse()) {
      await db.schema.createTable(drop.tableName, (table) => {
        for (const [fieldName, field] of Object.entries(drop.fields)) {
          buildColumn(table, drop.columns[fieldName], field, columnBuilderRegistry);
        }
        for (const c of drop.constraints ?? []) addConstraint(table, c);
      });
    }

    for (const [modelName, changes] of Object.entries(plan.fieldChanges).reverse()) {
      const model = modelRegistry.getModel(modelName);
      await applyOptionChanges(db, model.tableName, changes, "down", columnBuilderRegistry);
      if (hasColumnChanges(changes, keys.added[modelName])) await db.schema.alterTable(model.tableName, (table) => {
        for (const drop of changes.dropFields) {
          buildColumn(table, drop.columnName, drop.field, columnBuilderRegistry);
        }
        for (const fk of keys.added[modelName] ?? []) table.dropForeign(fk.column);
        for (const rename of changes.columnRenames) {
          table.renameColumn(rename.toColumn, rename.fromColumn);
        }
        for (const rename of changes.renameFields) {
          table.renameColumn(rename.toColumn, rename.fromColumn);
        }
      });
      // Added columns go after the table's other changes are undone (generated columns, see schema/columns.js).
      await dropColumns(db, model.tableName, changes.addFields.map((fieldName) => model.columns[fieldName]));
    }

    for (const { model, fk } of [...keys.creation.deferred].reverse()) {
      await db.schema.alterTable(model.tableName, (table) => table.dropForeign(fk.column));
    }
    for (const model of [...keys.creation.order].reverse()) {
      await db.schema.dropTable(model.tableName);
    }

    for (const rename of [...plan.renameModels].reverse()) {
      await db.schema.renameTable(rename.toTable, rename.fromTable);
    }
  };

  return { up, down, summary: describePlan(plan) };
}

function hasColumnChanges(changes, addedKeys) {
  return (
    changes.renameFields.length > 0 ||
    changes.columnRenames.length > 0 ||
    changes.addFields.length > 0 ||
    changes.dropFields.length > 0 ||
    (addedKeys ?? []).length > 0
  );
}

/**
 * Since 0.2.0: column option changes and model constraints, after the columns themselves exist
 * (up) / before they're renamed back (down). Constraints that went away are dropped first, so a
 * column they cover can be rebuilt; new ones are added last, once the columns have their final form.
 */
async function applyOptionChanges(db, tableName, changes, direction, columnBuilderRegistry) {
  const options = changes.optionChanges ?? [];
  const added = changes.addConstraints ?? [];
  const dropped = changes.dropConstraints ?? [];
  const [first, last] = direction === "up" ? [dropped, added] : [added, dropped];
  if (first.length > 0) await db.schema.alterTable(tableName, (table) => first.forEach((c) => dropConstraint(table, c)));
  const ordered = direction === "up" ? options : [...options].reverse();
  for (const change of ordered) {
    const [from, to] = direction === "up" ? [change.from, change.to] : [change.to, change.from];
    await alterColumn(db, tableName, change.column, from, to, columnBuilderRegistry);
  }
  if (last.length > 0) await db.schema.alterTable(tableName, (table) => last.forEach((c) => addConstraint(table, c)));
}

function describeDestructive(plan) {
  const lines = [];
  for (const drop of plan.dropModels) {
    lines.push(`drop model "${drop.modelName}" (table "${drop.tableName}")`);
  }
  for (const [modelName, changes] of Object.entries(plan.fieldChanges)) {
    for (const drop of changes.dropFields) {
      lines.push(`${modelName}: drop field "${drop.fieldName}" (column "${drop.columnName}")`);
    }
  }
  return lines;
}

function describeTypeChanges(plan) {
  const lines = [];
  for (const [modelName, changes] of Object.entries(plan.fieldChanges)) {
    for (const change of changes.typeChanges) {
      lines.push(`${modelName}: field "${change.fieldName}" ${change.from} -> ${change.to}`);
    }
  }
  return lines;
}
