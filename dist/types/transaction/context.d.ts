/** Runs `fn` inside a scope where `trx` is the open transaction for `baseClient`. */
export declare function runInTransactionScope(baseClient: any, trx: any, fn: any): any;
/**
 * The transaction open in this async flow for `db`'s connection, or null. A `db` that is already a
 * transaction is used as given (null here). A finished transaction is never returned: code still
 * running after its commit (a timer started inside it, say) goes back to the connection itself.
 *
 * @param {import('knex').Knex} db
 * @returns {import('knex').Knex.Transaction | null}
 */
export declare function ambientTransaction(db: import('knex').Knex): import('knex').Knex.Transaction | null;
/**
 * Which connection an operation runs on: an explicit `{ trx }` first, then the transaction open in
 * this async flow, then `db` itself. Every ORM entry point resolves its connection through this.
 *
 * @param {import('knex').Knex} db
 * @param {import('knex').Knex.Transaction} [trx]
 */
export declare function resolveDb(db: import('knex').Knex, trx?: import('knex').Knex.Transaction): import("knex").Knex<any, any[]>;
/**
 * The innermost unfinished transaction open in this async flow, on any connection, or null. For
 * APIs that take no connection at all, like the public `afterCommit(fn)`.
 *
 * @returns {import('knex').Knex.Transaction | null}
 */
export declare function currentTransaction(): import('knex').Knex.Transaction | null;
/** Whether a transaction for `client` is open (and unfinished) in this async flow. */
export declare function holdsTransactionFor(client: any): boolean;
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
export declare function inTransactionIf<T>(needed: boolean, db: import('knex').Knex, fn: (db: import('knex').Knex) => Promise<T>): Promise<T>;
