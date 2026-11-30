import knexFactory from "knex";
import { instrumentConnection } from "./dialect/transaction-guard.js";

/**
 * Supported dialects for Phase 0. More can be added later without
 * touching call sites, since everything routes through this factory.
 */
const DIALECTS = /** @type {const} */ (["sqlite", "postgres"]);

/**
 * @typedef {Object} ConnectionConfig
 * @property {"sqlite"|"postgres"} dialect
 * @property {string} [filename]            - sqlite only, e.g. ":memory:" or a file path
 * @property {string} [connectionString]    - postgres only
 * @property {boolean|object} [ssl]         - postgres only: passed to the `pg` driver (`true`, or
 *   `{ rejectUnauthorized, ca, ... }`). Since 0.1.7.
 * @property {{ min?: number, max?: number, idleTimeoutMillis?: number, afterCreate?: Function }} [pool]
 *   - Knex pool settings (Postgres default: min 2, max 10; SQLite: 1 connection). An `afterCreate`
 *   of your own runs after the ORM's (SQLite turns foreign keys on there). Since 0.1.7.
 * @property {number} [acquireConnectionTimeout] - ms to wait for a free pooled connection before
 *   failing (Knex default 60000). Since 0.1.7.
 * @property {boolean} [wal] - sqlite only, since 0.2.0: a database file is opened in WAL mode with
 *   `synchronous = NORMAL` (default `true`) - each write commits without waiting for the disk
 *   twice, ~10-20x faster for single writes, and readers in other processes don't block the
 *   writer. A committed write can be lost on a power cut or OS crash (never on an app crash), and
 *   the database is never corrupted. The `-wal` / `-shm` files next to the database are part of
 *   it while it's open. `false` uses SQLite's classic rollback journal (journal_mode = DELETE,
 *   synchronous = FULL), switching back a file that was in WAL mode. Ignored for ":memory:".
 * @property {boolean} [preparedStatements] - postgres only, since 0.2.0: find() and findOne() reuse
 *   named prepared statements, parsed and planned once per pooled connection (default `true`). Set
 *   `false` behind a pooler that doesn't keep one server session per client connection
 *   (pgbouncer in transaction mode before 1.21), where a named statement may not exist on the next
 *   query's session.
 * @property {boolean} [fastPath] - since 0.2.0: `false` builds every find() with Knex, as before
 *   0.2.0, instead of writing plain finds as SQL directly. Results are the same either way; this is
 *   an escape hatch, not a tuning knob.
 */

/**
 * Creates a Knex instance for the given dialect. This is the single
 * chokepoint all DB access should go through, so dialect quirks stay
 * isolated here instead of leaking into model/query code.
 *
 * @param {ConnectionConfig} config
 * @returns {import('knex').Knex}
 */
export function createConnection(config) {
  if (!config || !DIALECTS.includes(config.dialect)) {
    throw new Error(
      `Unsupported or missing dialect. Expected one of: ${DIALECTS.join(", ")}`,
    );
  }

  const shared = config.acquireConnectionTimeout === undefined ? {} : { acquireConnectionTimeout: config.acquireConnectionTimeout };

  if (config.dialect === "sqlite") {
    const { afterCreate: userAfterCreate, ...pool } = config.pool ?? {};
    return instrumentConnection(knexFactory({
      client: "better-sqlite3",
      connection: {
        filename: config.filename ?? ":memory:",
      },
      useNullAsDefault: true,
      kiriLower: true, // read by the domain compiler's ilike: kiri_lower() exists on these connections
      ...(config.fastPath === false ? { kiriFastPath: false } : {}),
      ...shared,
      pool: {
        ...pool,
        // SQLite only enforces foreign keys on connections that ask for it (off by default).
        afterCreate(connection, done) {
          connection.pragma("foreign_keys = ON");
          if (!connection.memory) {
            if (config.wal === false) {
              connection.pragma("journal_mode = DELETE");
              connection.pragma("synchronous = FULL");
            } else {
              connection.pragma("journal_mode = WAL");
              connection.pragma("synchronous = NORMAL");
            }
          }
          // Unicode-aware lower-case for case-insensitive matching (SQLite's lower() only folds A-Z).
          connection.function("kiri_lower", { deterministic: true }, (value) => (typeof value === "string" ? value.toLowerCase() : value));
          if (userAfterCreate) userAfterCreate(connection, done);
          else done(null, connection);
        },
      },
    }));
  }

  if (config.dialect === "postgres") {
    if (!config.connectionString) {
      throw new Error("postgres dialect requires a connectionString");
    }
    return instrumentConnection(knexFactory({
      client: "pg",
      connection: config.ssl === undefined ? config.connectionString : { connectionString: config.connectionString, ssl: config.ssl },
      ...(config.fastPath === false ? { kiriFastPath: false } : {}),
      ...(config.preparedStatements === false ? { kiriPreparedStatements: false } : {}),
      ...shared,
      ...(config.pool ? { pool: config.pool } : {}),
    }));
  }

  // Unreachable given the guard above, but keeps the function honest.
  throw new Error(`Unhandled dialect: ${config.dialect}`);
}

/**
 * Gracefully closes a Knex connection. Wrapped so call sites (and tests)
 * don't need to know about `.destroy()` vs other cleanup APIs if that
 * ever changes per-dialect.
 *
 * @param {import('knex').Knex} db
 */
export async function closeConnection(db) {
  await db.destroy();
}

export { DIALECTS };
