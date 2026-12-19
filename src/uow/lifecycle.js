import { diffEntity, ENTITY_META, originalValues, originalValue, markClean, revertSave } from "./entity.js";
import { assertPrimaryKeyUntouched } from "../crud/prepare-write.js";
import { SaveDeletedError, StaleDocumentError } from "../global/errors.js";
import { ValidationError } from "../crud/errors.js";
import { modelRuleErrors, hasModelRules } from "../crud/rules.js";
import { versionFieldOf, withOnUpdateValues, VERSION_BUMP, softDeleteFieldOf, generatedFieldsOf, writesPlainly } from "../models/managed-fields.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { inTransactionIf } from "../transaction/context.js";
import { queueAfterCommit, onRollback } from "../transaction/after-commit.js";

/**
 * The context every hook receives as its second argument (since 0.2.0):
 * `hook(record, { event, isNew, trx, changes, original, model })`.
 *
 * - `event`: "create" | "update" | "delete" (and "upsert" before an upsert knows which it is)
 * - `isNew`: true for a create, false for an update or delete, undefined before an upsert decides
 * - `trx`: the transaction the write runs in, or null when it runs without one. Model calls in the
 *   hook join it on their own; `trx` is there for raw Knex queries and for passing on explicitly.
 * - `changes`: the fields being written (a create's values, an update's changed fields). A
 *   before-hook may add to it - the additions are written too.
 * - `original`: the values as read from the database, before this change (null for a create).
 * - `model`: the model's name.
 *
 * @typedef {Object} HookContext
 * @property {"create"|"update"|"delete"|"upsert"} event
 * @property {boolean|undefined} isNew
 * @property {import('knex').Knex.Transaction|null} trx
 * @property {Record<string, unknown>|null} changes
 * @property {Record<string, unknown>|null} original
 * @property {string} model
 */

/** @returns {HookContext} */
export function hookContext(db, event, { isNew, changes = null, original = null, model }) {
  return { event, isNew, trx: db?.isTransaction ? db : null, changes, original, model };
}

/**
 * Runs the after-hooks of a write that just happened on `db`: `after<Event>` and `afterSave` (not for
 * deletes) now, inside the transaction, and `afterCommit` once it commits.
 */
export async function runAfterHooks(hooks, modelName, db, event, record, ctx) {
  if (!hooks) return;
  const name = event === "create" ? "afterCreate" : event === "update" ? "afterUpdate" : "afterDelete";
  await hooks.run(modelName, name, record, ctx);
  if (event !== "delete") await hooks.run(modelName, "afterSave", record, ctx);
  if (hooks.has(modelName, ["afterCommit"])) {
    await queueAfterCommit(db, () => hooks.run(modelName, "afterCommit", record, ctx));
  }
}

/**
 * Saves a tracked document's changes - shared by the global API's `doc.save()` and UnitOfWork.
 *
 * When the model has hooks, the before-hooks, the UPDATE and the after-hooks run as one atomic
 * unit: in the open transaction if there is one, else in a transaction of their own. A hook that
 * throws undoes the write and whatever the hooks wrote (since 0.2.0; before, after-hooks ran
 * outside it and a before-hook's own writes survived a failed save).
 *
 * Before-hooks may change the document itself (`record.updatedAt = new Date()`) or add to
 * `ctx.changes`; both are written. On any failure the document's values are put back as they
 * were before save() - nothing was persisted.
 *
 * @param {Object} params
 * @param {Record<string, unknown>} params.entity
 * @param {import('../models/define-model.js').ModelDescriptor} params.model
 * @param {string} params.modelName
 * @param {import('./hooks.js').HookRegistry} [params.hooks]
 * @param {import('knex').Knex} params.db - already resolved (explicit trx / ambient / connection)
 * Since 0.4.0, after the before-hooks: the model's `validate` rules run on the document (a refusal
 * is a ValidationError and nothing is written), `onUpdate` fields (`updatedAt`) get their value,
 * and with a `version` field the UPDATE only matches the row at the version that was read - and
 * adds 1 to it; if another save got there first, nothing is written and StaleDocumentError says so.
 *
 * @param {(db: import('knex').Knex, changes: Record<string, unknown>, guard?: Record<string, unknown>) => Promise<number>} params.write -
 *   the UPDATE of the row, also matching `guard` (the version) when given; returns rows affected
 * @param {(db: import('knex').Knex, field: string) => Promise<unknown[]>} [params.read] - one field
 *   of the row as it is now ([] when it's gone): tells a stale save from a deleted row
 */
export async function saveEntityLifecycle({ entity, model, modelName, hooks, db, write, read }) {
  const dirty = diffEntity(entity, model);
  if (Object.keys(dirty).length === 0) return entity;

  // No hooks on this model: the UPDATE alone, no hook context or snapshot copy (since 0.2.0).
  if (!(hooks?.has(modelName) ?? false)) return saveWithoutHooks(entity, model, modelName, db, write, read, dirty);

  const originalSnapshot = originalValues(entity);

  try {
    assertPrimaryKeyUntouched(model, dirty); // before any hook sees an id change
    await inTransactionIf(hooks?.has(modelName) ?? false, db, async (conn) => {
      const ctx = hookContext(conn, "update", { isNew: false, changes: dirty, original: originalSnapshot, model: modelName });
      if (hooks) {
        const beforeHooks = { ...dirty };
        await hooks.run(modelName, "beforeUpdate", entity, ctx);
        await hooks.run(modelName, "beforeSave", entity, ctx);
        // A before-hook may have set fields on the document itself - new ones, or ones already being
        // saved (`record.email = record.email.toLowerCase()`): the document's value wins for those.
        // A field the hook changed only through ctx.changes keeps that value.
        for (const [key, value] of Object.entries(diffEntity(entity, model))) {
          if (!(key in dirty) || !Object.is(value, beforeHooks[key])) dirty[key] = value;
        }
        assertPrimaryKeyUntouched(model, dirty);
      }
      await checkModelRules(model, entity, ctx);
      await writeTracked({ entity, model, modelName, conn, write, read, dirty });
      // Dirty's final values onto both the document and its snapshot (a hook may have added some).
      const before = {};
      for (const [key, value] of Object.entries(dirty)) {
        before[key] = originalSnapshot[key];
        entity[key] = value;
        markClean(entity, key, value);
      }
      onRollback(conn, () => revertSave(entity, before));
      await runAfterHooks(hooks, modelName, conn, "update", entity, ctx);
    });
  } catch (error) {
    // Nothing persisted: the document goes back to what the database holds.
    for (const key of Object.keys(dirty)) {
      entity[key] = originalSnapshot[key];
      markClean(entity, key, originalSnapshot[key]);
    }
    throw error;
  }
  return entity;
}

/** The error for a save() that matched no row: deleted since it was read, or never committed. */
function saveDeletedError(entity, modelName) {
  return new SaveDeletedError(
    entity[ENTITY_META]?.createRolledBack
      ? `save() on "${modelName}" did not affect any rows: the transaction that created this document rolled back, so its row was never committed.`
      : `save() on "${modelName}" did not affect any rows: the row was deleted since it was read.`
  );
}

/**
 * The UPDATE of a document's changes, with what kiri manages (since 0.4.0): `onUpdate` values for
 * fields the save doesn't set, and the version check. On return `dirty` holds every value written,
 * the new version included, for the caller to put on the document.
 */
async function writeTracked({ entity, model, modelName, conn, write, read, dirty }) {
  Object.assign(dirty, withOnUpdateValues(model, dirty));
  const versionField = versionFieldOf(model);
  if (versionField === null) {
    if (!(await write(conn, dirty))) throw saveDeletedError(entity, modelName);
    await readGenerated(model, conn, read, dirty);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(dirty, versionField)) {
    throw new ValidationError(modelName, { [versionField]: [`is the version field of "${modelName}": kiri sets it (+1 on each save)`] });
  }
  const expected = originalValue(entity, versionField);
  const affected = await write(conn, { ...dirty, [versionField]: VERSION_BUMP }, { [versionField]: expected });
  if (!affected) throw await staleOrDeleted({ entity, model, modelName, conn, read, versionField, expected, action: "save()" });
  dirty[versionField] = expected + 1;
  await readGenerated(model, conn, read, dirty);
}

/**
 * Generated columns (since 0.4.0) the database just recomputed, read back so the document holds
 * what the row holds. Only models that have them pay for the read.
 */
async function readGenerated(model, conn, read, dirty) {
  for (const field of generatedFieldsOf(model)) {
    if (!read) return;
    const [value] = await read(conn, field);
    if (value !== undefined) dirty[field] = value;
  }
}

/** Why a version-checked write matched no row: someone saved it since (stale), or it's gone. */
async function staleOrDeleted({ entity, model, modelName, conn, read, versionField, expected, action }) {
  const [actual] = read ? await read(conn, versionField) : [];
  if (actual === undefined) return action === "save()" ? saveDeletedError(entity, modelName) : null;
  const id = entity[primaryKeyOf(model)];
  return new StaleDocumentError(
    `${action} on "${modelName}" (id ${id}) was refused: the row was saved by someone else since this document was read ` +
      `(version ${expected}, now ${actual}). Nothing was written: read it again and apply the change to what it holds now.`,
    { model: modelName, id, expected, actual }
  );
}

/**
 * A soft delete of a document (since 0.4.0): one UPDATE of its row - the deletion time, `onUpdate`
 * fields and the version (checked like a save's) - whose values then go onto the document. A
 * document already marked deleted is left as it is: the time it was deleted at stays.
 */
async function markDeleted({ entity, model, modelName, conn, update, read, softField, versionField }) {
  if (originalValue(entity, softField) !== null && originalValue(entity, softField) !== undefined) return 0;
  const changes = withOnUpdateValues(model, { [softField]: new Date() });
  let guard;
  let expected;
  if (versionField !== null) {
    expected = originalValue(entity, versionField);
    guard = { [versionField]: expected };
  }
  const affected = await update(conn, versionField === null ? changes : { ...changes, [versionField]: VERSION_BUMP }, guard);
  if (!affected) {
    if (versionField !== null) {
      const stale = await staleOrDeleted({ entity, model, modelName, conn, read, versionField, expected, action: "delete()" });
      if (stale) throw stale;
    }
    return 0;
  }
  if (versionField !== null) changes[versionField] = expected + 1;
  const before = {};
  for (const [key, value] of Object.entries(changes)) {
    before[key] = originalValue(entity, key);
    entity[key] = value;
    markClean(entity, key, value);
  }
  onRollback(conn, () => revertSave(entity, before));
  return affected;
}

/** The model's `validate` rules on the document about to be saved (since 0.4.0). */
async function checkModelRules(model, entity, ctx) {
  if (!hasModelRules(model)) return;
  const errors = await modelRuleErrors(model, entity, ctx);
  if (errors) throw new ValidationError(model.name, errors);
}

/** saveEntityLifecycle() for a model without hooks: same result, less work. */
async function saveWithoutHooks(entity, model, modelName, db, write, read, dirty) {
  const before = {};
  for (const key of Object.keys(dirty)) before[key] = originalValue(entity, key);
  try {
    assertPrimaryKeyUntouched(model, dirty); // refused like any failure: the document goes back
    if (hasModelRules(model)) {
      await checkModelRules(model, entity, hookContext(db, "update", { isNew: false, changes: { ...dirty }, original: originalValues(entity), model: modelName }));
    }
    // A model with no onUpdate / version / generated field: the UPDATE and nothing else, as in 0.3.0.
    if (writesPlainly(model)) {
      if (!(await write(db, dirty))) throw saveDeletedError(entity, modelName);
    } else {
      await writeTracked({ entity, model, modelName, conn: db, write, read, dirty });
    }
    for (const [key, value] of Object.entries(dirty)) {
      if (!(key in before)) {
        before[key] = originalValue(entity, key); // onUpdate / version: written too, put back on rollback
        entity[key] = value;
      }
      markClean(entity, key, value);
    }
    // A rollback of the transaction this ran in undoes the UPDATE: the document goes back with it.
    onRollback(db, () => revertSave(entity, before));
  } catch (error) {
    for (const [key, value] of Object.entries(before)) {
      entity[key] = value;
      markClean(entity, key, value);
    }
    throw error;
  }
  return entity;
}

/**
 * Deletes a tracked document - shared by the global API's `doc.delete()` and UnitOfWork. Hooks and
 * the DELETE are one atomic unit when the model has hooks, as for saves.
 *
 * @returns {Promise<number>} rows deleted
 */
export async function deleteEntityLifecycle({ entity, model, modelName, hooks, db, write, update, read, soft }) {
  // With a version field (since 0.4.0) the DELETE only matches the row at the version that was read:
  // deleting a row someone else just changed would lose their change too.
  const versionField = model ? versionFieldOf(model) : null;
  // Soft delete (since 0.4.0): the model's own choice, unless `{ soft: false }` erases the row.
  const softField = model ? softDeleteFieldOf(model) : null;
  if (soft === true && softField === null) {
    throw new ValidationError(modelName, { soft: [`model "${modelName}" has no soft delete (add \`softDelete: true\`), so delete({ soft: true }) can't keep the row`] });
  }
  const softly = softField !== null && soft !== false;
  const remove = async (conn) => {
    if (softly) return markDeleted({ entity, model, modelName, conn, update, read, softField, versionField });
    if (versionField === null) return write(conn);
    const expected = originalValue(entity, versionField);
    const affected = await write(conn, { [versionField]: expected });
    if (!affected) {
      const stale = await staleOrDeleted({ entity, model, modelName, conn, read, versionField, expected, action: "delete()" });
      if (stale) throw stale;
    }
    return affected;
  };
  if (!(hooks?.has(modelName) ?? false)) return remove(db);
  return inTransactionIf(hooks?.has(modelName) ?? false, db, async (conn) => {
    const ctx = hookContext(conn, "delete", { isNew: false, original: originalValues(entity), model: modelName });
    ctx.soft = softly; // since 0.4.0: true when the row is kept and marked
    if (hooks) await hooks.run(modelName, "beforeDelete", entity, ctx);
    const affected = await remove(conn);
    await runAfterHooks(hooks, modelName, conn, "delete", entity, ctx);
    return affected;
  });
}
