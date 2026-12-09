import { driverFor } from "../driver/index.js";
import { runInTransactionScope, holdsTransactionFor } from "../transaction/context.js";
import { flushAfterCommit, discardAfterCommit } from "../transaction/after-commit.js";
import { resolveDialectValues, dialectOfClient } from "../fields/storage.js";

/**
 * Thrown when code running inside a transaction issues a raw query on the connection itself while
 * that transaction holds SQLite's only pooled connection: the query would wait for a connection
 * the transaction never gives back. Since 0.2.0 model calls join the open transaction on their
 * own, so this is left for raw Knex queries (`db("table")...` instead of `trx("table")...`).
 */
export class TransactionDeadlockError extends Error {
  constructor(message) {
    super(message);
    this.name = "TransactionDeadlockError";
  }
}

const INSTRUMENTED = Symbol.for("kiri-orm.transactionGuard");

const SQLITE_HOLD = Symbol("kiri-orm.sqliteHold");

/**
 * The SQLite connection, to use right now without the pool - or null (since 0.3.0).
 *
 * better-sqlite3 runs a statement synchronously, so the direct SQL path can take the connection,
 * run one statement and be done within a single synchronous step: no other code runs in between,
 * so nothing can interleave with it. That's safe only while nobody holds the connection - no
 * transaction, no Knex query in flight in another async flow - and this counts exactly that: every
 * acquire and release on the client goes through instrumentConnection()'s wrappers. Skipping the
 * pool saves its promises and timers (about 4.5 us of a 16 us findOne).
 *
 * @param {import('knex').Knex.Client} client - the base client (not a transaction's)
 * @returns {object | null}
 */
export function sqliteConnectionNow(client) {
  const hold = client[SQLITE_HOLD];
  if (hold === undefined || hold.holders !== 0) return null;
  const connection = hold.connection;
  return connection !== null && connection.open === true ? connection : null;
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
export function instrumentConnection(db) {
  const client = db?.client;
  if (!client || db.isTransaction || client[INSTRUMENTED] || typeof client.transaction !== "function") return db;
  client[INSTRUMENTED] = true;
  resolveBoundValues(client);

  const transaction = client.transaction;
  client.transaction = function scopedTransaction(container, config, outerTx) {
    if (typeof container !== "function") return transaction.call(this, container, config, outerTx);
    const state = { trx: null, rolledBack: false };
    const tx = transaction.call(
      this,
      (trx) => {
        opened(state, trx);
        scopeSavepoints(client, trx);
        return runInTransactionScope(client, trx, () => container(trx));
      },
      config,
      outerTx
    );
    return finishWith(tx, state, true);
  };

  // The driver adapter's setup for each connection Knex hands out (since 0.3.0; pg: one query at a time).
  const driver = driverFor(dialectOfClient(client));
  if (driver?.prepareConnection) {
    const acquireConnection = client.acquireConnection;
    client.acquireConnection = async function preparedAcquireConnection() {
      return driver.prepareConnection(await acquireConnection.call(this));
    };
  }

  if (isSqlite(client)) {
    // Who holds the connection (since 0.3.0): see sqliteConnectionNow().
    const hold = { holders: 0, connection: null };
    Object.defineProperty(client, SQLITE_HOLD, { value: hold });
    const releaseConnection = client.releaseConnection;
    client.releaseConnection = function countedReleaseConnection(connection) {
      hold.holders--;
      return releaseConnection.call(this, connection);
    };
    const acquireConnection = client.acquireConnection;
    const countedAcquire = function () {
      return acquireConnection.call(this).then((connection) => {
        hold.holders++;
        hold.connection = connection;
        return connection;
      });
    };
    client.acquireConnection = function guardedAcquireConnection() {
      if (poolMax(client) === 1 && holdsTransactionFor(client)) {
        return Promise.reject(
          new TransactionDeadlockError(
            "A query was issued outside the open transaction it runs in. On SQLite the transaction holds the only " +
              "connection, so this query would wait for it forever. Model calls join the open transaction by themselves; " +
              "for a raw Knex query, run it on the transaction: trx(\"table\")... instead of db(\"table\")..."
          )
        );
      }
      return countedAcquire.call(this);
    };
  }
  return db;
}

const BINDINGS_RESOLVED = Symbol.for("kiri-orm.dialectValues");

/**
 * Field values whose stored form depends on the database (a `decimal` is a scaled integer on SQLite,
 * numeric text on Postgres) travel through query building as DialectValue objects and are resolved
 * here, when Knex prepares a query's bindings. Patched on the dialect's client class, so it covers
 * the per-transaction clients Knex derives from it too; it only touches DialectValue objects, so other
 * Knex instances in the process are unaffected.
 */
function resolveBoundValues(client) {
  const proto = Object.getPrototypeOf(client);
  if (!proto || proto[BINDINGS_RESOLVED] || typeof proto.prepBindings !== "function") return;
  const prepBindings = proto.prepBindings;
  proto.prepBindings = function prepBindingsWithDialectValues(bindings) {
    return prepBindings.call(this, resolveDialectValues(bindings, dialectOfClient(this)));
  };
  proto[BINDINGS_RESOLVED] = true;
}

/** @deprecated since 0.2.0 - the 0.1.7 name of instrumentConnection(). */
export const guardTransactions = instrumentConnection;

/**
 * Savepoints (`trx.transaction(fn)`) go through a per-transaction client the instance patch above
 * doesn't reach, so each transaction object gets its own patch: the savepoint's callback runs in
 * its own scope, and its rollback drops what was queued inside it.
 */
function scopeSavepoints(client, trx) {
  const savepoint = trx.transaction;
  if (typeof savepoint !== "function") return;
  const scoped = function scopedSavepoint(container, options) {
    if (typeof container !== "function") return savepoint.call(this, container, options);
    const state = { trx: null, rolledBack: false };
    const tx = savepoint.call(
      this,
      (inner) => {
        opened(state, inner);
        scopeSavepoints(client, inner);
        return runInTransactionScope(client, inner, () => container(inner));
      },
      options
    );
    return finishWith(tx, state, false);
  };
  // Knex defines `transaction` on the transaction object as read-only (but configurable).
  Object.defineProperty(trx, "transaction", { value: scoped, writable: false, configurable: true });
  trx.savepoint = scoped;
}

/**
 * Records a transaction as it opens, and catches an explicit `trx.rollback()`: with Knex's
 * doNotRejectOnRollback that settles the transaction successfully, which must not run its
 * after-commit work.
 */
function opened(state, trx) {
  state.trx = trx;
  const rollback = trx.rollback;
  trx.rollback = function (...args) {
    state.rolledBack = true;
    return rollback.apply(this, args);
  };
}

/**
 * Hooks the end of a Knex Transaction (a thenable whose `_promise` settles when it commits or rolls
 * back) without changing what the caller receives.
 */
function finishWith(tx, state, outermost) {
  if (!tx || typeof tx.then !== "function" || !("_promise" in tx)) return tx;
  tx._promise = tx._promise.then(
    async (value) => {
      if (state.trx && state.rolledBack) discardAfterCommit(state.trx);
      else if (state.trx && outermost) await flushAfterCommit(state.trx);
      return value;
    },
    (error) => {
      if (state.trx) discardAfterCommit(state.trx);
      throw error;
    }
  );
  return tx;
}

function isSqlite(client) {
  const name = client.config?.client;
  return typeof name === "string" ? name.includes("sqlite") : /sqlite/i.test(client.dialect ?? "");
}

function poolMax(client) {
  return client.pool?.max ?? client.config?.pool?.max ?? 1;
}
