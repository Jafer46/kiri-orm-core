import { sqliteDriver } from "./sqlite.js";
import { postgresDriver } from "./postgres.js";

/**
 * Driver adapters (since 0.3.0): the one place that knows how each database driver runs a
 * statement. Everything above them - the direct SQL path, the row mapping - sees one shape,
 * whatever the driver:
 *
 *   run(connection, sql, values, { settings, method })
 *     -> { columns: string[], rows: unknown[][] }   a statement that returns rows (rows as arrays,
 *                                                   one value per column, in `columns` order)
 *     -> { count: number }                          an UPDATE or DELETE: rows affected
 *
 * Driver-specific options stay inside the adapter: better-sqlite3's `.raw()` (rows as arrays) in
 * sqlite.js, pg's `rowMode: "array"` and named prepared statements in postgres.js. A driver added
 * later (node:sqlite, kiri's own Postgres driver) is one more file here.
 *
 * Knex still runs transactions, schema changes, migrations and every query the direct path
 * declines; those rows arrive as objects, and fromRows() (crud/row-mapping.js) reads both shapes.
 *
 * Each adapter also has:
 *   sync                    true when run() returns its result directly (no Promise to await)
 *   prepareConnection(c)    optional: set up each connection Knex hands out, Knex's own queries
 *                           included (pg: one query at a time, see postgres.js)
 *   createState(config)     per-connection-config state, kept on the direct path's settings
 *   forgetStatements(state) called when this connection runs DDL: prepared statements may be stale
 *   handleError(error, { settings, inTransaction })
 *                           "retry" when the statement didn't run and Knex can run it instead;
 *                           may throw a clearer error; undefined to rethrow `error` as is
 */
const DRIVERS = { sqlite: sqliteDriver, postgres: postgresDriver };

/** @param {"sqlite" | "postgres"} dialect */
export function driverFor(dialect) {
  return DRIVERS[dialect];
}
