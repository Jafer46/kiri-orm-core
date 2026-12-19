/** Every column of the table, generated ones included. @returns {Promise<Set<string>>} */
export declare function existingColumnNames(db: any, tableName: any): Promise<Set<string>>;
/** The columns that hold stored values - the ones a row copy can write (SQLite only). @returns {Promise<string[]>} */
export declare function sqliteWritableColumns(db: any, tableName: any): Promise<string[]>;
/**
 * Drops columns from a table (since 0.4.0, used by migrations). On SQLite, Knex drops a column by
 * rebuilding the table, and that rebuild loses track of generated columns ("table has 5 columns but
 * 6 values were supplied"). So on a SQLite table that has generated columns this uses SQLite's own
 * ALTER TABLE ... DROP COLUMN (3.35+; every supported better-sqlite3 bundles a newer one), generated
 * columns first - one may be computed from another being dropped. Postgres drops through Knex,
 * generated columns first for the same reason.
 *
 * @param {import('knex').Knex} db
 * @param {string} tableName
 * @param {string[]} columns
 */
export declare function dropColumns(db: import('knex').Knex, tableName: string, columns: string[]): Promise<void>;
