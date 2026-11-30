import { getConnection } from "./connect.js";
import { resolveDb } from "../transaction/context.js";

/**
 * Runs `fn` inside a transaction on the default connection.
 *
 * Since 0.2.0 every model call made while `fn` runs joins the transaction on its own - in `fn`,
 * in a helper it calls, in a hook - so `{ trx }` no longer has to be passed along (it still works,
 * and `fn` still receives the transaction for raw Knex queries: `trx("table")...`).
 *
 * Called while a transaction is already open in this async flow, it opens a savepoint inside it:
 * if `fn` throws, only the savepoint's work is undone and the error propagates to the outer code.
 *
 * Writes and their before/after hooks commit or roll back together. `afterCommit` hooks run once
 * the outermost transaction has committed, before this promise resolves (an error there rejects it,
 * though the data stays committed).
 *
 * @template T
 * @param {(trx: import('knex').Knex.Transaction) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function transaction(fn) {
  return resolveDb(getConnection()).transaction(fn);
}
