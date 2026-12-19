export type HookContext = {
    event: "create" | "update" | "delete" | "upsert";
    isNew: boolean | undefined;
    trx: import('knex').Knex.Transaction | null;
    changes: Record<string, unknown> | null;
    original: Record<string, unknown> | null;
    model: string;
};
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
export declare function hookContext(db: any, event: any, { isNew, changes, original, model }: {
    changes?: null | undefined;
    isNew: any;
    model: any;
    original?: null | undefined;
}): HookContext;
/**
 * Runs the after-hooks of a write that just happened on `db`: `after<Event>` and `afterSave` (not for
 * deletes) now, inside the transaction, and `afterCommit` once it commits.
 */
export declare function runAfterHooks(hooks: any, modelName: any, db: any, event: any, record: any, ctx: any): Promise<void>;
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
export declare function saveEntityLifecycle({ entity, model, modelName, hooks, db, write, read }: {
    entity: Record<string, unknown>;
    model: import('../models/define-model.js').ModelDescriptor;
    modelName: string;
    hooks?: import('./hooks.js').HookRegistry;
    db: import('knex').Knex;
    write: (db: import('knex').Knex, changes: Record<string, unknown>, guard?: Record<string, unknown>) => Promise<number>;
    read?: (db: import('knex').Knex, field: string) => Promise<unknown[]>;
}): Promise<any>;
/**
 * Deletes a tracked document - shared by the global API's `doc.delete()` and UnitOfWork. Hooks and
 * the DELETE are one atomic unit when the model has hooks, as for saves.
 *
 * @returns {Promise<number>} rows deleted
 */
export declare function deleteEntityLifecycle({ entity, model, modelName, hooks, db, write, update, read, soft }: {
    db: any;
    entity: any;
    hooks: any;
    model: any;
    modelName: any;
    read: any;
    soft: any;
    update: any;
    write: any;
}): Promise<number>;
