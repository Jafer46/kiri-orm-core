import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The transactions open in the current async flow (since 0.2.0).
 *
 * Every transaction started with a container - `db.transaction(async (trx) => ...)`, the global
 * `transaction()`, `client.transaction()`, savepoints inside them, and the ORM's own internal
 * transactions - runs its callback inside a scope recorded here (see instrumentConnection()).
 * Any model call made in that callback, however deep (a hook, a helper in another file), finds
 * the transaction through resolveDb() and joins it, without `{ trx }` being passed along.
 *
 * A scope: { baseClient, trx, parent } - `baseClient` is the Knex client of the connection the
 * transaction belongs to, so a transaction on one connection is never joined by queries meant for
 * another; `parent` is the enclosing scope (nested transactions and savepoints).
 */
const scopes = new AsyncLocalStorage();

/** Runs `fn` inside a scope where `trx` is the open transaction for `baseClient`. */
export function runInTransactionScope(baseClient, trx, fn) {
  return scopes.run({ baseClient, trx, parent: scopes.getStore() }, fn);
}

/**
 * The transaction open in this async flow for `db`'s connection, or null. A `db` that is already a
 * transaction is used as given (null here). A finished transaction is never returned: code still
 * running after its commit (a timer started inside it, say) goes back to the connection itself.
 *
 * @param {import('knex').Knex} db
 * @returns {import('knex').Knex.Transaction | null}
 */
export function ambientTransaction(db) {
  if (!db || db.isTransaction || !db.client) return null;
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (scope.baseClient === db.client) return scope.trx.isCompleted() ? null : scope.trx;
  }
  return null;
}

/**
 * Which connection an operation runs on: an explicit `{ trx }` first, then the transaction open in
 * this async flow, then `db` itself. Every ORM entry point resolves its connection through this.
 *
 * @param {import('knex').Knex} db
 * @param {import('knex').Knex.Transaction} [trx]
 */
export function resolveDb(db, trx) {
  return trx ?? ambientTransaction(db) ?? db;
}

/**
 * The innermost unfinished transaction open in this async flow, on any connection, or null. For
 * APIs that take no connection at all, like the public `afterCommit(fn)`.
 *
 * @returns {import('knex').Knex.Transaction | null}
 */
export function currentTransaction() {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (!scope.trx.isCompleted()) return scope.trx;
  }
  return null;
}

/** Whether a transaction for `client` is open (and unfinished) in this async flow. */
export function holdsTransactionFor(client) {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (scope.baseClient === client && !scope.trx.isCompleted()) return true;
  }
  return false;
}

/**
 * Runs `fn(db)` in a transaction when `needed` and `db` isn't one already; otherwise on `db` as is.
 * Used to make a write and its hooks one atomic unit only when there are hooks to protect.
 *
 * @template T
 * @param {boolean} needed
 * @param {import('knex').Knex} db
 * @param {(db: import('knex').Knex) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function inTransactionIf(needed, db, fn) {
  if (!needed || db.isTransaction) return fn(db);
  return db.transaction((trx) => fn(trx));
}
