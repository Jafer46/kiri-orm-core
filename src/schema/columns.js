/**
 * A table's columns as the database has them (since 0.4.0). SQLite's PRAGMA table_info - what
 * Knex's columnInfo()/hasColumn() read - leaves generated columns out; PRAGMA table_xinfo lists
 * them, marked `hidden` 2 (virtual) or 3 (stored). Without it, syncModels() saw a generated column
 * as missing and tried to add it again on every run.
 */
const isSqlite = (db) => String(db.client?.config?.client ?? "").includes("sqlite");

/** Every column of the table, generated ones included. @returns {Promise<Set<string>>} */
export async function existingColumnNames(db, tableName) {
  if (!isSqlite(db)) return new Set(Object.keys(await db(tableName).columnInfo()));
  const rows = await db.raw("SELECT name FROM pragma_table_xinfo(?)", [tableName]);
  return new Set(rows.map((row) => row.name));
}

/** The columns that hold stored values - the ones a row copy can write (SQLite only). @returns {Promise<string[]>} */
export async function sqliteWritableColumns(db, tableName) {
  const rows = await db.raw("SELECT name, hidden FROM pragma_table_xinfo(?)", [tableName]);
  return rows.filter((row) => Number(row.hidden) === 0).map((row) => row.name);
}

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
export async function dropColumns(db, tableName, columns) {
  if (columns.length === 0) return;
  if (isSqlite(db)) {
    const info = await db.raw("SELECT name, hidden FROM pragma_table_xinfo(?)", [tableName]);
    const generated = new Set(info.filter((row) => Number(row.hidden) >= 2).map((row) => row.name));
    if (generated.size > 0) {
      const ordered = [...columns.filter((c) => generated.has(c)), ...columns.filter((c) => !generated.has(c))];
      for (const column of ordered) {
        // SQLite won't drop an indexed column: its own indexes (CREATE INDEX - how kiri makes both
        // `index` and `unique` there) go with it, as they would on Postgres.
        for (const index of await db.raw("SELECT name FROM pragma_index_list(?) WHERE origin = 'c'", [tableName])) {
          const covered = await db.raw("SELECT name FROM pragma_index_info(?)", [index.name]);
          if (covered.some((c) => c.name === column)) await db.raw("DROP INDEX ??", [index.name]);
        }
        await db.raw("ALTER TABLE ?? DROP COLUMN ??", [tableName, column]);
      }
      return;
    }
  }
  if (isSqlite(db)) {
    await db.schema.alterTable(tableName, (table) => {
      for (const column of columns) table.dropColumn(column);
    });
    return;
  }
  // Postgres (since 0.4.0): a column a generated column reads can't be dropped before it, so the
  // generated ones go first - one statement each, in this order.
  const generated = new Set(
    (
      await db.raw(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND is_generated = 'ALWAYS'",
        [tableName]
      )
    ).rows.map((row) => row.column_name)
  );
  const ordered = generated.size === 0 ? columns : [...columns.filter((c) => generated.has(c)), ...columns.filter((c) => !generated.has(c))];
  await db.schema.alterTable(tableName, (table) => {
    for (const column of ordered) table.dropColumn(column);
  });
}
