/**
 * Inserts each record, or - when a row with the same `conflict` key exists - updates that row
 * instead, in one `INSERT ... ON CONFLICT` statement per chunk (since 0.2.0). Atomic per row:
 * two requests upserting the same key at once can't both insert, unlike find-then-create.
 *
 *   await User.upsert({ email, name }, { conflict: ["email"] });
 *   await User.upsertMany(rows, { conflict: ["orgId", "email"], update: ["name"] });
 *   await Tag.upsertMany(names.map((name) => ({ name })), { conflict: ["name"], update: false }); // insert if missing
 *
 * Options:
 * - `conflict` (required): the fields that decide whether a row "already exists". They must form a
 *   unique key - the primary key, a `unique: true` field, or a `constraints.unique` entry - because
 *   that's what the database checks.
 * - `update`: the fields to overwrite when the row exists. Default: the fields you passed (never
 *   the conflict fields or the primary key; defaults for fields you left out aren't written over
 *   existing values). An array picks them; `false` means insert-if-missing and leave existing rows alone.
 *
 * Hooks: `beforeSave(record, ctx)` runs first with ctx.event "upsert" and ctx.isNew undefined -
 * whether it will insert isn't known yet. After the write, each row gets `afterCreate` or
 * `afterUpdate` (ctx.event / ctx.isNew say which), then `afterSave` and `afterCommit`, as for
 * create and save. With `update: false`, a row that already existed runs no after-hooks: nothing
 * was written. Postgres reports which rows were inserted; SQLite (one writer at a time) is checked
 * for existing keys inside the same transaction.
 *
 * Returns the stored records (documents, through runtime.wrap) in input order. Relation values
 * aren't accepted here - upsert the related rows separately.
 *
 * @param {import('./create-many.js').CreateRuntime} runtime
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>[]} dataList
 * @param {{ conflict: string[]|string, update?: string[]|false, trx?: import('knex').Knex.Transaction, chunkSize?: number, labels?: string[] }} options
 */
export declare function upsertRecords(runtime: import('./create-many.js').CreateRuntime, model: import('../models/define-model.js').ModelDescriptor, dataList: Record<string, unknown>[], options?: {
    conflict: string[] | string;
    update?: string[] | false;
    trx?: import('knex').Knex.Transaction;
    chunkSize?: number;
    labels?: string[];
}): Promise<any>;
