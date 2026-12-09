export declare function outermostTransaction(trx: any): any;
/**
 * Runs `fn` after `db` commits, or now when `db` isn't a transaction.
 *
 * @param {import('knex').Knex} db
 * @param {() => unknown} fn
 */
export declare function afterCommit(db: import('knex').Knex, fn: () => unknown): Promise<void>;
/** Runs everything queued on a committed outermost transaction, in order. */
export declare function flushAfterCommit(root: any): Promise<void>;
/** Drops what was queued inside `trx` (and the savepoints inside it), because it rolled back. */
export declare function discardAfterCommit(trx: any): void;
