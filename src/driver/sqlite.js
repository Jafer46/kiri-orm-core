import { CACHEABLE_SQL_LENGTH } from "./limits.js";

/**
 * better-sqlite3 adapter (since 0.3.0; the statement cache is from 0.2.0's direct path).
 *
 * Statements are prepared once and cached per connection, up to SQLITE_STATEMENTS_PER_CONNECTION
 * (the oldest is dropped first). A statement that returns rows is switched to `.raw(true)`, so
 * better-sqlite3 hands back each row as an array instead of building an object per row; its column
 * names are read once, when it's prepared. better-sqlite3 runs synchronously and re-prepares a
 * statement on its own after a schema change, so nothing goes stale here.
 */
const SQLITE_STATEMENTS_PER_CONNECTION = 500;
const statementsByConnection = new WeakMap(); // connection -> Map<sql, { statement, columns }>

export const sqliteDriver = {
  name: "sqlite",
  sync: true,

  createState() {
    return {};
  },

  forgetStatements() {},

  handleError() {
    return undefined;
  },

  run(connection, sql, values, context) {
    let statements = statementsByConnection.get(connection);
    if (!statements) statementsByConnection.set(connection, (statements = new Map()));
    let entry = statements.get(sql);
    if (!entry) {
      const statement = connection.prepare(sql);
      entry = { statement, columns: null };
      if (statement.reader) {
        statement.raw(true);
        entry.columns = statement.columns().map((column) => column.name);
      }
      if (sql.length <= CACHEABLE_SQL_LENGTH) {
        if (statements.size >= SQLITE_STATEMENTS_PER_CONNECTION) statements.delete(statements.keys().next().value);
        statements.set(sql, entry);
      }
    }
    // Exact integers (BigInt) for a statement reading a model with a bigint field (since 0.4.0, see
    // crud/exact-integers.js) - set on every run: the cached statement is shared by SQL text.
    if (entry.columns) entry.statement.safeIntegers(context?.exact === true);
    return entry.columns
      ? { columns: entry.columns, rows: entry.statement.all(values) }
      : { count: entry.statement.run(values).changes };
  },
};
