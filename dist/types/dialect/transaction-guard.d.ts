/**
 * Thrown when code running inside a transaction issues a raw query on the connection itself while
 * that transaction holds SQLite's only pooled connection: the query would wait for a connection
 * the transaction never gives back. Since 0.2.0 model calls join the open transaction on their
 * own, so this is left for raw Knex queries (`db("table")...` instead of `trx("table")...`).
 */
export declare class TransactionDeadlockError extends Error {
    constructor(message: any);
}
/**
 * Instruments a connection's Knex client so transactions follow the code that runs in them.
 * Idempotent; applied by createConnection(), connect() and every Repository.
 *
 * 1. Scoping (both databases, since 0.2.0). Every transaction started with a container runs that
 *    container inside a scope (transaction/context.js), and so does every savepoint inside it -
 *    so model calls in it, hooks included, join it without `{ trx }`.
 * 2. After-commit work (since 0.2.0). When an outermost transaction commits, what was queued with
 *    afterCommit() runs before `await db.transaction(...)` resumes; on rollback it is dropped.
 * 3. SQLite deadlock guard (since 0.1.7). Inside a transaction's own async flow, a query that skips
 *    the transaction and asks the pool for a connection waits forever on SQLite's single
 *    connection - it fails at once with TransactionDeadlockError instead. A query from another
 *    request isn't in that flow and still waits its turn. Pools of more than one connection are
 *    left alone.
 *
 * @template {import('knex').Knex} T
 * @param {T} db
 * @returns {T}
 */
export declare function instrumentConnection<T extends import('knex').Knex>(db: T): T;
/** @deprecated since 0.2.0 - the 0.1.7 name of instrumentConnection(). */
export declare const guardTransactions: typeof instrumentConnection;
