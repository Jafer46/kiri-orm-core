export declare function outermostTransaction(trx: any): any;
/**
 * Runs `fn` after `db` commits, or now when `db` isn't a transaction. The ORM's own entry point
 * (the `afterCommit` hook), with the connection it resolved.
 *
 * @param {import('knex').Knex} db
 * @param {() => unknown} fn
 */
export declare function queueAfterCommit(db: import('knex').Knex, fn: () => unknown): Promise<void>;
/**
 * Runs `fn` once the transaction open in this async flow commits - the outermost one, so a
 * savepoint's release doesn't count - or right away outside a transaction:
 *
 *   await transaction(async () => {
 *     const order = await Order.create(data);
 *     afterCommit(() => queue.publish("order.created", { id: order.id }));
 *   });
 *
 * A rollback (of the transaction, or of the savepoint the call was made in) drops `fn`. An error it
 * throws reaches whoever awaited the outermost `transaction()`. Outside a transaction it returns a
 * promise of `fn`'s result. `afterCommit(trx, fn)` (0.2.0's form) queues on `trx`.
 *
 * @param {(() => unknown) | import('knex').Knex} fnOrTrx
 * @param {() => unknown} [fn]
 * @returns {Promise<unknown>}
 */
export declare function afterCommit(fnOrTrx: (() => unknown) | import('knex').Knex, fn?: () => unknown): Promise<unknown>;
/**
 * Registers `fn` to run if `db` - or the transaction it is part of - rolls back (since 0.2.0). The
 * ORM uses it to put tracked documents back to what the database holds after a rollback undid
 * their save(). Callbacks are synchronous and run in reverse order of registration, so several
 * saves of one document unwind to its value before the first. Nothing is registered outside a
 * transaction (an autocommitted write can't roll back).
 *
 * @param {import('knex').Knex} db
 * @param {() => void} fn
 */
export declare function onRollback(db: import('knex').Knex, fn: () => void): void;
/** Runs everything queued on a committed outermost transaction, in order. */
export declare function flushAfterCommit(root: any): Promise<void>;
/** Drops what was queued inside `trx` (and the savepoints inside it), because it rolled back. */
export declare function discardAfterCommit(trx: any): void;
