/** @param {boolean} value */
export declare function __setKnexOnlyForTests(value: boolean): void;
/**
 * The SQL and bound values for a find(), or null when the direct path doesn't handle it (the caller
 * then builds the query with Knex). Throws the errors the Knex path would for a bad filter, order or
 * page - the same functions validate and cast both.
 *
 * @param {import('knex').Knex} baseDb - the connection (not a transaction)
 * @param {object} model
 * @param {Record<string, unknown>|unknown[]} filter
 * @param {string[]|null} columns - planSelect().columns
 * @param {{ orderBy?: unknown, limit?: number, offset?: number, lock?: unknown }} options
 * @param {import('../fields/registry.js').FieldTypeRegistry} registry
 * @returns {{ sql: string, values: unknown[], settings: object } | null}
 */
export declare function compileFastFind(baseDb: import('knex').Knex, model: object, filter: Record<string, unknown> | unknown[], columns: string[] | null, options: {
    orderBy?: unknown;
    limit?: number;
    offset?: number;
    lock?: unknown;
}, registry: import('../fields/registry.js').FieldTypeRegistry): {
    sql: string;
    values: unknown[];
    settings: object;
} | null;
/**
 * INSERT ... RETURNING for rows already in column form (toRow() output), or null for Knex. Unset
 * columns get the column's DEFAULT on Postgres and NULL on SQLite (Knex's `useNullAsDefault`), as a
 * Knex multi-row insert gives them.
 *
 * @param {import('knex').Knex} db - the connection or a transaction on it
 * @param {object} model
 * @param {Record<string, unknown>[]} rows
 */
export declare function compileFastInsert(db: import('knex').Knex, model: object, rows: Record<string, unknown>[]): {
    sql: string;
    values: any[];
    settings: any;
    method: string;
    exact: any;
} | null;
/**
 * UPDATE ... SET ... WHERE, returning the number of rows changed, or null for Knex. `row` is in
 * column form; `expressions` are Value.increment() / decrement() ({ column, operator, amount }).
 * Filters compile as for find(); one that compiles to no condition at all is left to Knex.
 */
export declare function compileFastUpdate(db: any, model: any, filter: any, row: any, expressions: any, registry: any): {
    sql: string;
    values: any[];
    settings: any;
    method: string;
} | null;
/** DELETE ... WHERE, returning the number of rows deleted, or null for Knex. */
export declare function compileFastDelete(db: any, model: any, filter: any, registry: any): {
    sql: string;
    values: any[];
    settings: any;
    method: string;
} | null;
/**
 * Runs a compiled statement on `db` (the connection, or the transaction it resolved to) through the
 * connection's driver adapter (src/driver/): the rows of a select or an insert ... returning, as
 * `{ columns, rows }` with each row an array (since 0.3.0; read them with fromRows()), or the
 * number of rows an update or delete changed - or undefined when the adapter says the statement
 * didn't run and Knex can run it instead (a stale Postgres statement outside a transaction).
 *
 * @param {import('knex').Knex} db
 * @param {{ sql: string, values: unknown[], settings: object, method: string }} compiled
 * Returns the result itself, not a Promise, when it ran synchronously (SQLite outside a
 * transaction, see sqliteConnectionNow()); callers `await` it either way.
 *
 * @returns {{ columns: string[], rows: unknown[][] } | number | undefined | Promise<{ columns: string[], rows: unknown[][] } | number | undefined>}
 */
export declare function runFast(db: import('knex').Knex, compiled: {
    sql: string;
    values: unknown[];
    settings: object;
    method: string;
}): {
    columns: string[];
    rows: unknown[][];
} | number | undefined | Promise<{
    columns: string[];
    rows: unknown[][];
} | number | undefined>;
