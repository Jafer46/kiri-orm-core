import { diffEntity, ENTITY_META, originalValues, originalValue, markClean, revertSave } from "./entity.js";
import { assertPrimaryKeyUntouched } from "../crud/prepare-write.js";
import { SaveDeletedError } from "../global/errors.js";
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
 * @param {(db: import('knex').Knex, changes: Record<string, unknown>) => Promise<number>} params.write - the UPDATE; returns rows affected
 */
export async function saveEntityLifecycle({ entity, model, modelName, hooks, db, write }) {
  const dirty = diffEntity(entity, model);
  if (Object.keys(dirty).length === 0) return entity;

  // No hooks on this model: the UPDATE alone, no hook context or snapshot copy (since 0.2.0).
  if (!(hooks?.has(modelName) ?? false)) return saveWithoutHooks(entity, model, modelName, db, write, dirty);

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

      const affected = await write(conn, dirty);
      if (!affected) throw saveDeletedError(entity, modelName);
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

/** saveEntityLifecycle() for a model without hooks: same result, less work. */
async function saveWithoutHooks(entity, model, modelName, db, write, dirty) {
  const before = {};
  for (const key of Object.keys(dirty)) before[key] = originalValue(entity, key);
  try {
    assertPrimaryKeyUntouched(model, dirty); // refused like any failure: the document goes back
    const affected = await write(db, dirty);
    if (!affected) throw saveDeletedError(entity, modelName);
    for (const [key, value] of Object.entries(dirty)) markClean(entity, key, value);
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
export async function deleteEntityLifecycle({ entity, modelName, hooks, db, write }) {
  if (!(hooks?.has(modelName) ?? false)) return write(db);
  return inTransactionIf(hooks?.has(modelName) ?? false, db, async (conn) => {
    const ctx = hookContext(conn, "delete", { isNew: false, original: originalValues(entity), model: modelName });
    if (hooks) await hooks.run(modelName, "beforeDelete", entity, ctx);
    const affected = await write(conn);
    await runAfterHooks(hooks, modelName, conn, "delete", entity, ctx);
    return affected;
  });
}
