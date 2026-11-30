/**
 * Supported dialects for Phase 0. More can be added later without
 * touching call sites, since everything routes through this factory.
 */
declare const DIALECTS: readonly ["sqlite", "postgres"];
export type ConnectionConfig = {
    dialect: "sqlite" | "postgres";
    /**
     * - sqlite only, e.g. ":memory:" or a file path
     */
    filename?: string;
    /**
     * - postgres only
     */
    connectionString?: string;
    /**
     * - postgres only: passed to the `pg` driver (`true`, or
     * `{ rejectUnauthorized, ca, ... }`). Since 0.1.7.
     */
    ssl?: boolean | object;
    /**
     * - Knex pool settings (Postgres default: min 2, max 10; SQLite: 1 connection). An `afterCreate`
     * of your own runs after the ORM's (SQLite turns foreign keys on there). Since 0.1.7.
     */
    pool?: {
        min?: number;
        max?: number;
        idleTimeoutMillis?: number;
        afterCreate?: Function;
    };
    /**
     * - ms to wait for a free pooled connection before
     * failing (Knex default 60000). Since 0.1.7.
     */
    acquireConnectionTimeout?: number;
    /**
     * - sqlite only, since 0.2.0: a database file is opened in WAL mode with
     * `synchronous = NORMAL` (default `true`) - each write commits without waiting for the disk
     * twice, ~10-20x faster for single writes, and readers in other processes don't block the
     * writer. A committed write can be lost on a power cut or OS crash (never on an app crash), and
     * the database is never corrupted. The `-wal` / `-shm` files next to the database are part of
     * it while it's open. `false` uses SQLite's classic rollback journal (journal_mode = DELETE,
     * synchronous = FULL), switching back a file that was in WAL mode. Ignored for ":memory:".
     */
    wal?: boolean;
    /**
     * - postgres only, since 0.2.0: find() and findOne() reuse
     * named prepared statements, parsed and planned once per pooled connection (default `true`). Set
     * `false` behind a pooler that doesn't keep one server session per client connection
     * (pgbouncer in transaction mode before 1.21), where a named statement may not exist on the next
     * query's session.
     */
    preparedStatements?: boolean;
    /**
     * - since 0.2.0: `false` builds every find() with Knex, as before
     * 0.2.0, instead of writing plain finds as SQL directly. Results are the same either way; this is
     * an escape hatch, not a tuning knob.
     */
    fastPath?: boolean;
};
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
export declare function createConnection(config: ConnectionConfig): import('knex').Knex;
/**
 * Gracefully closes a Knex connection. Wrapped so call sites (and tests)
 * don't need to know about `.destroy()` vs other cleanup APIs if that
 * ever changes per-dialect.
 *
 * @param {import('knex').Knex} db
 */
export declare function closeConnection(db: import('knex').Knex): Promise<void>;
export { DIALECTS };
