import { currentTransaction } from "./context.js";

/**
 * Work deferred until a transaction commits (since 0.2.0): the `afterCommit` hook, and anything
 * else registered with afterCommit(fn). And, since 0.2.0, work that undoes in-memory state when a
 * transaction rolls back (onRollback()).
 *
 * Callbacks are queued on the OUTERMOST transaction - a savepoint's release isn't a commit - and run
 * in order once it commits. A rollback drops them: the outermost transaction's rollback drops all of
 * them; a savepoint's rollback (inside a transaction that still commits) drops only those queued
 * inside that savepoint. Outside any transaction there is nothing to wait for and the callback runs
 * at once.
 *
 * instrumentConnection() calls flushAfterCommit() when a transaction it started commits, before the
 * caller's `await db.transaction(...)` resumes; so an error thrown there reaches that caller (the
 * data is already committed - it is the side effect that failed).
 */
const queues = new WeakMap(); // outermost transactor -> [{ owner, fn }]
const rollbackQueues = new WeakMap(); // outermost transactor -> [{ owner, fn }]

export function outermostTransaction(trx) {
  let current = trx;
  while (current.parentTransaction) current = current.parentTransaction;
  return current;
}

/**
 * Runs `fn` after `db` commits, or now when `db` isn't a transaction. The ORM's own entry point
 * (the `afterCommit` hook), with the connection it resolved.
 *
 * @param {import('knex').Knex} db
 * @param {() => unknown} fn
 */
export async function queueAfterCommit(db, fn) {
  if (!db?.isTransaction) {
    await fn();
    return;
  }
  const root = outermostTransaction(db);
  if (!queues.has(root)) queues.set(root, []);
  queues.get(root).push({ owner: db, fn });
}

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
export function afterCommit(fnOrTrx, fn) {
  if (typeof fnOrTrx !== "function" || fn !== undefined) {
    if (typeof fn !== "function") return Promise.reject(new TypeError("afterCommit(fn) expects a function"));
    return queueAfterCommit(fnOrTrx, fn);
  }
  const trx = currentTransaction();
  if (trx) return queueAfterCommit(trx, fnOrTrx);
  try {
    return Promise.resolve(fnOrTrx());
  } catch (error) {
    return Promise.reject(error);
  }
}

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
export function onRollback(db, fn) {
  if (!db?.isTransaction) return;
  const root = outermostTransaction(db);
  if (!rollbackQueues.has(root)) rollbackQueues.set(root, []);
  rollbackQueues.get(root).push({ owner: db, fn });
}

/** Runs everything queued on a committed outermost transaction, in order. */
export async function flushAfterCommit(root) {
  rollbackQueues.delete(root); // committed: nothing left to undo
  const queue = queues.get(root);
  if (!queue) return;
  queues.delete(root);
  const errors = [];
  for (const { fn } of queue) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} afterCommit callbacks failed (the transaction had committed)`);
}

/** Drops what was queued inside `trx` (and the savepoints inside it), because it rolled back. */
export function discardAfterCommit(trx) {
  const root = outermostTransaction(trx);
  const inside = (owner) => {
    for (let t = owner; t; t = t.parentTransaction) if (t === trx) return true;
    return false;
  };
  runRollbackCallbacks(root, trx === root ? () => true : inside);
  if (root === trx) {
    queues.delete(root);
    return;
  }
  const queue = queues.get(root);
  if (!queue) return;
  queues.set(root, queue.filter((entry) => !inside(entry.owner)));
}

/** Runs (newest first) and removes the rollback callbacks registered inside the rolled-back part. */
function runRollbackCallbacks(root, isInside) {
  const queue = rollbackQueues.get(root);
  if (!queue) return;
  const undone = queue.filter((entry) => isInside(entry.owner));
  const kept = queue.filter((entry) => !isInside(entry.owner));
  if (kept.length) rollbackQueues.set(root, kept);
  else rollbackQueues.delete(root);
  for (let i = undone.length - 1; i >= 0; i--) {
    try {
      undone[i].fn();
    } catch {
      // Restoring in-memory state must never hide the rollback's own error.
    }
  }
}
