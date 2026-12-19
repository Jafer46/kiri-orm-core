import { castValue } from "../fields/cast-value.js";
import { toStorage, DialectValue } from "../fields/storage.js";
import { parseDomain } from "../domain/parse.js";
import { objectFilterNeedsDomain, objectFilterToDomain } from "../domain/object-filter.js";
import { castLeafValue, likeToGlob } from "../domain/compile.js";
import { filterValue } from "../fields/filter-value.js";
import { resolveOrder, nullsSql } from "./order.js";
import { driverFor } from "../driver/index.js";
import { sqliteConnectionNow } from "../dialect/transaction-guard.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { needsExactIntegers } from "./exact-integers.js";

/**
 * The direct path for find(), findOne(), inserts, and updates / deletes by filter (since 0.2.0).
 *
 * Knex builds every query from scratch: a builder object, a compiler pass, then the driver parses
 * the SQL text again. For the queries an application sends most - rows of one table matched on
 * its own fields, sorted and paged - that work is the same every time. Here such a find is written
 * as SQL text directly, and the statement the database prepared for that text is reused:
 *
 * - SQLite (better-sqlite3): the prepared statement, cached per connection.
 * - Postgres (pg): a named prepared statement, parsed and planned once per connection.
 *   `createConnection({ preparedStatements: false })` sends unnamed statements instead, for
 *   poolers that don't keep a session per client (pgbouncer in transaction mode).
 *
 * How a statement runs on each driver - and returns its rows, as arrays - is the driver adapters'
 * business (src/driver/, since 0.3.0); this file only writes the SQL and runs it on the right
 * connection.
 *
 * Everything else still goes through Knex: relation paths in a filter ("author.name"), computed
 * fields, locks, a Knex instance configured with wrapIdentifier /
 * postProcessResponse / debug, any other driver. The compile functions return null for those and
 * the caller builds the query with Knex as before.
 *
 * Nothing a caller can see changes: the values bound are the ones the Knex path binds (the same
 * casting functions produce them), the query runs on the connection Knex would use (the pool, or
 * the open transaction's connection), and the connection's `query` / `query-response` /
 * `query-error` events fire as they do for Knex queries, so query logging, the N+1 monitor and
 * tests that count queries see these too.
 */

// Test-only switch (see test/setup.js): every connection behaves as if made with `fastPath: false`, so
// the whole suite can run on Knex and must give the same results as on the direct path.
let knexOnlyForTests = false;
/** @param {boolean} value */
export function __setKnexOnlyForTests(value) {
  knexOnlyForTests = value;
}

let queryUid = 0;
const settingsByConfig = new WeakMap(); // Knex client config -> settings (or null: the direct path doesn't apply)

/**
 * What the direct path needs to know about a connection, or null when it doesn't apply to it.
 *
 * @param {import('knex').Knex.Client} client - the connection's own (non-transaction) client
 */
function settingsOf(client) {
  const config = client?.config;
  if (!config) return null;
  let settings = settingsByConfig.get(config);
  if (settings !== undefined) return settings;
  settings = null;
  const name = String(config.client ?? "");
  const driver = name === "better-sqlite3" ? "sqlite" : name === "pg" || name === "postgres" || name === "postgresql" ? "postgres" : null;
  const plain =
    !config.wrapIdentifier && !config.postProcessResponse && !config.debug && config.kiriFastPath !== false && !knexOnlyForTests;
  if (driver && plain) {
    settings = {
      dialect: driver,
      driver: driverFor(driver),
      lower: config.kiriLower ? "kiri_lower" : "LOWER",
      nullAsDefault: Boolean(config.useNullAsDefault), // SQLite: what an unset column of a multi-row insert gets
      watching: false,
      named: false, // Postgres named prepared statements (set by the adapter's state)
    };
    Object.assign(settings, settings.driver.createState(config));
  }
  settingsByConfig.set(config, settings);
  // Listening needs the connection's own client: a transaction's client is thrown away with it.
  if (settings?.named && !settings.watching && !client.transacting) watchSchemaChanges(client, settings);
  return settings;
}

/**
 * A Postgres prepared statement fails ("cached plan must not change result type") once a table it
 * reads changes shape. DDL this connection runs - sync, migrations, a raw ALTER, in a transaction or
 * not - tells the driver adapter to retire its statements; the next find prepares new ones.
 */
function watchSchemaChanges(client, settings) {
  if (typeof client.on !== "function") return;
  settings.watching = true;
  client.on("query", (query) => {
    if (typeof query?.sql === "string" && DDL.test(query.sql)) settings.driver.forgetStatements(settings);
  });
}

// DDL, after any leading whitespace and SQL comments.
const DDL = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(alter|drop|create|comment|truncate)\b/i;

const quote = (identifier) => (identifier === "*" ? "*" : `"${String(identifier).replace(/"/g, '""')}"`);
const quoteTable = (name) => String(name).split(".").map(quote).join(".");

/** The quoted table and column names of a model, computed once per model descriptor. */
const quotedByModel = new WeakMap();
function quotedNames(model) {
  let names = quotedByModel.get(model);
  if (!names) {
    const columns = {};
    for (const [field, column] of Object.entries(model.columns)) columns[field] = quote(column);
    names = { table: quoteTable(model.tableName), columns, all: Object.values(columns).join(", ") };
    quotedByModel.set(model, names);
  }
  return names;
}

class Unsupported extends Error {}
const UNSUPPORTED = new Unsupported();

/** Collects bound values and writes their placeholders. */
class Bindings {
  constructor(dialect) {
    this.dialect = dialect;
    this.values = [];
  }

  /** A placeholder for `value` (cast and in storage form), or throws UNSUPPORTED for a value Knex would bind differently. */
  add(value) {
    if (value instanceof DialectValue) value = value.resolve(this.dialect);
    if (value === undefined) throw UNSUPPORTED; // Knex reports undefined bindings: let it
    if (this.dialect === "sqlite") {
      // What Knex's better-sqlite3 client does to bindings before it runs a statement.
      if (value instanceof Date) value = value.valueOf();
      else if (typeof value === "boolean") value = Number(value);
    }
    if (!isPlainBinding(value)) throw UNSUPPORTED;
    this.values.push(value);
    return this.dialect === "postgres" ? `$${this.values.length}` : "?";
  }
}

/** Postgres: one array parameter for a whole `in` list (`= ANY($1)`), whatever its length. */
Bindings.prototype.addArray = function addArray(values) {
  const resolved = values.map((value) => (value instanceof DialectValue ? value.resolve(this.dialect) : value));
  if (!resolved.every((value) => value !== undefined && isPlainBinding(value))) throw UNSUPPORTED;
  this.values.push(resolved);
  return `$${this.values.length}`;
};

function isPlainBinding(value) {
  const type = typeof value;
  return value === null || type === "string" || type === "number" || type === "bigint" || type === "boolean" || value instanceof Date || value instanceof Uint8Array;
}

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
export function compileFastFind(baseDb, model, filter, columns, options, registry) {
  if (options.lock !== undefined) return null;
  const settings = settingsOf(baseDb.client);
  if (!settings) return null;
  try {
    const names = quotedNames(model);
    const bindings = new Bindings(settings.dialect);
    const where = condition(filter, model, names, bindings, settings, registry);

    const order = resolveOrder(model, options);
    const key = primaryKeyOf(model);
    let orderSql = "";
    for (const { field, direction, nulls } of order) {
      const placement = nullsSql(settings.dialect, field === key ? null : model.fields[field], direction, nulls);
      orderSql += `${orderSql ? ", " : " order by "}${names.columns[field]} ${direction}${placement}`;
    }

    // Postgres prepared statements name every column: a column added to the table later (a
    // migration run by another process) then doesn't change what the statement returns.
    const select = columns ? columns.map(quote).join(", ") : returnedColumns(settings, names);
    let sql = `select ${select} from ${names.table}${where ? ` where ${where}` : ""}${orderSql}`;
    const { limit, offset } = options;
    const skip = offset !== undefined && offset > 0; // OFFSET 0 is left out, as on the Knex path
    if (limit !== undefined || (skip && settings.dialect === "sqlite")) sql += ` limit ${bindings.add(limit ?? -1)}`;
    if (skip) sql += ` offset ${bindings.add(offset)}`;
    return { sql, values: bindings.values, settings, method: "select", exact: settings.dialect === "sqlite" && needsExactIntegers(model) };
  } catch (error) {
    if (error === UNSUPPORTED) return null;
    throw error;
  }
}

/** What a Postgres statement returns for a model's rows: every column by name (see compileFastFind()). */
function returnedColumns(settings, names) {
  return settings.named ? names.all : "*";
}

/**
 * INSERT ... RETURNING for rows already in column form (toRow() output), or null for Knex. Unset
 * columns get the column's DEFAULT on Postgres and NULL on SQLite (Knex's `useNullAsDefault`), as a
 * Knex multi-row insert gives them.
 *
 * @param {import('knex').Knex} db - the connection or a transaction on it
 * @param {object} model
 * @param {Record<string, unknown>[]} rows
 */
export function compileFastInsert(db, model, rows) {
  const settings = settingsOf(db.client);
  if (!settings || rows.length === 0 || (settings.dialect === "sqlite" && !settings.nullAsDefault)) return null;
  try {
    const columnSet = new Set();
    for (const row of rows) for (const key of Object.keys(row)) columnSet.add(key);
    if (columnSet.size === 0) return null; // DEFAULT VALUES rows: insertDefaultRows()
    const columns = [...columnSet].sort();
    const names = quotedNames(model);
    const bindings = new Bindings(settings.dialect);
    const tuples = rows.map((row) => `(${columns.map((column) => (row[column] === undefined ? (settings.dialect === "postgres" ? "DEFAULT" : bindings.add(null)) : bindings.add(row[column]))).join(", ")})`);
    const sql = `insert into ${names.table} (${columns.map(quote).join(", ")}) values ${tuples.join(", ")} returning ${returnedColumns(settings, names)}`;
    return { sql, values: bindings.values, settings, method: "insert", exact: settings.dialect === "sqlite" && needsExactIntegers(model) };
  } catch (error) {
    if (error === UNSUPPORTED) return null;
    throw error;
  }
}

/**
 * UPDATE ... SET ... WHERE, returning the number of rows changed, or null for Knex. `row` is in
 * column form; `expressions` are Value.increment() / decrement() ({ column, operator, amount }).
 * Filters compile as for find(); one that compiles to no condition at all is left to Knex.
 */
export function compileFastUpdate(db, model, filter, row, expressions, registry) {
  const settings = settingsOf(db.client);
  if (!settings) return null;
  try {
    const names = quotedNames(model);
    const bindings = new Bindings(settings.dialect);
    const sets = [];
    for (const [column, value] of Object.entries(row)) if (value !== undefined) sets.push(`${quote(column)} = ${bindings.add(value)}`);
    for (const { column, operator, amount } of expressions) sets.push(`${quote(column)} = ${quote(column)} ${operator} ${bindings.add(amount)}`);
    if (sets.length === 0) return null;
    const where = condition(filter, model, names, bindings, settings, registry);
    if (!where) return null;
    return { sql: `update ${names.table} set ${sets.join(", ")} where ${where}`, values: bindings.values, settings, method: "update" };
  } catch (error) {
    if (error === UNSUPPORTED) return null;
    throw error;
  }
}

/** DELETE ... WHERE, returning the number of rows deleted, or null for Knex. */
export function compileFastDelete(db, model, filter, registry) {
  const settings = settingsOf(db.client);
  if (!settings) return null;
  try {
    const names = quotedNames(model);
    const bindings = new Bindings(settings.dialect);
    const where = condition(filter, model, names, bindings, settings, registry);
    if (!where) return null;
    return { sql: `delete from ${names.table} where ${where}`, values: bindings.values, settings, method: "del" };
  } catch (error) {
    if (error === UNSUPPORTED) return null;
    throw error;
  }
}

function condition(filter, model, names, bindings, settings, registry) {
  if (Array.isArray(filter)) return domainCondition(filter, model, names, bindings, settings, registry);
  // An object with operators is its domain (since 0.4.0); a path in it ("author.name") is declined there.
  if (objectFilterNeedsDomain(model, filter)) return domainCondition(objectFilterToDomain(model, filter), model, names, bindings, settings, registry);
  return objectCondition(filter ?? {}, model, names, bindings, registry);
}

/** `{ field: value, ... }`: equality on stored fields, ANDed (null is IS NULL). */
function objectCondition(filter, model, names, bindings, registry) {
  const parts = [];
  for (const [fieldName, value] of Object.entries(filter)) {
    const field = Object.prototype.hasOwnProperty.call(model.fields, fieldName) ? model.fields[fieldName] : undefined;
    if (!field || value === undefined) throw UNSUPPORTED; // computed field, unknown field (Knex's path reports it), undefined
    const column = names.columns[fieldName];
    parts.push(value === null ? `${column} is null` : `${column} = ${bindings.add(filterValue(field, "=", value, registry))}`);
  }
  return parts.join(" and ");
}

function domainCondition(domain, model, names, bindings, settings, registry) {
  return nodeCondition(parseDomain(domain), model, names, bindings, settings, registry);
}

/** One domain node as SQL; "" for an empty AND (matches everything). Same order of casting as compileNode(). */
function nodeCondition(node, model, names, bindings, settings, registry) {
  if (node.type === "leaf") return leafCondition(node, model, names, bindings, settings, registry);
  if (node.type === "and" || node.type === "or") {
    if (node.children.length === 0 && node.type === "and") return "";
    let parts = node.children.map((child) => nodeCondition(child, model, names, bindings, settings, registry));
    // An empty group matches everything: in an AND it drops out. Knex also drops one from an OR or a
    // NOT rather than treating it as "true" - leave those to Knex.
    if (node.type === "and") parts = parts.filter((part) => part !== "");
    else if (parts.some((part) => part === "")) throw UNSUPPORTED;
    if (parts.length === 0) return "";
    return parts.length === 1 ? parts[0] : `(${parts.join(node.type === "and" ? " and " : " or ")})`;
  }
  const inner = nodeCondition(node.children[0], model, names, bindings, settings, registry);
  if (inner === "") throw UNSUPPORTED;
  return `not (${inner})`;
}

function leafCondition(node, model, names, bindings, settings, registry) {
  const { field: fieldName, op } = node;
  if (fieldName.includes(".") || !Object.prototype.hasOwnProperty.call(model.fields, fieldName)) throw UNSUPPORTED; // relation path, computed, unknown
  const field = model.fields[fieldName];
  const column = names.columns[fieldName];
  const value = castLeafValue(field, fieldName, op, node.value, registry);
  switch (op) {
    case "=":
      return value === null ? `${column} is null` : `${column} = ${bindings.add(value)}`;
    case "!=":
      return value === null ? `${column} is not null` : `${column} != ${bindings.add(value)}`;
    case ">":
    case ">=":
    case "<":
    case "<=":
      return `${column} ${op} ${bindings.add(value)}`;
    case "in":
    case "not in":
      if (value.length === 0) return op === "in" ? "1 = 0" : "1 = 1";
      // Postgres: one array parameter, so every list length is the same statement (one prepared
      // statement, not one per length) and lists past 65,535 values fit. Same NULL semantics as IN.
      if (settings.dialect === "postgres") return `${column} ${op === "in" ? "= ANY" : "<> ALL"}(${bindings.addArray(value)})`;
      return `${column} ${op} (${value.map((v) => bindings.add(v)).join(", ")})`;
    case "like":
      return settings.dialect === "sqlite" ? `${column} GLOB ${bindings.add(likeToGlob(value))}` : `${column} like ${bindings.add(value)}`;
    case "ilike":
      return settings.dialect === "postgres" ? `${column} ILIKE ${bindings.add(value)}` : `${settings.lower}(${column}) LIKE ${settings.lower}(${bindings.add(value)}) ESCAPE '\\'`;
    // since 0.4.0 - the same SQL as the Knex path's handlers (domain/compile.js)
    case "between":
      return `${column} between ${bindings.add(value[0])} and ${bindings.add(value[1])}`;
    case "not like":
      return settings.dialect === "sqlite" ? `${column} NOT GLOB ${bindings.add(likeToGlob(value))}` : `${column} NOT LIKE ${bindings.add(value)}`;
    case "not ilike":
      return settings.dialect === "postgres" ? `${column} NOT ILIKE ${bindings.add(value)}` : `${settings.lower}(${column}) NOT LIKE ${settings.lower}(${bindings.add(value)}) ESCAPE '\\'`;
    default:
      throw UNSUPPORTED;
  }
}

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
export function runFast(db, compiled) {
  const { settings } = compiled;
  const client = db.client;
  if (db.isTransaction) {
    if (db.isCompleted?.()) return undefined; // Knex raises its "already complete" error
  } else if (settings.driver.sync) {
    // Nobody holds the connection: run on it now, without the pool (see sqliteConnectionNow()).
    const connection = sqliteConnectionNow(client);
    if (connection !== null) return runOn(db, client, connection, compiled);
  }
  return runPooled(db, client, compiled);
}

async function runPooled(db, client, compiled) {
  const connection = await client.acquireConnection();
  try {
    const result = runOn(db, client, connection, compiled);
    return compiled.settings.driver.sync ? result : await result;
  } finally {
    client.releaseConnection(connection);
  }
}

/** Runs the statement on `connection`: synchronously for a synchronous driver, else a Promise. */
function runOn(db, client, connection, { sql, values, settings, method, exact }) {
  const driver = settings.driver;
  // The query events Knex emits, built only when something listens (the N+1 detector, a logger).
  const event =
    client.listenerCount("query") + client.listenerCount("query-response") + client.listenerCount("query-error") > 0
      ? {
          method,
          options: {},
          timeout: false,
          cancelOnTimeout: false,
          bindings: values,
          sql,
          __knexQueryUid: `kiri${++queryUid}`,
          __knexUid: connection.__knexUid,
          __knexTxId: connection.__knexTxId,
        }
      : null;
  if (event !== null) client.emit("query", event);
  const context = { settings, method, exact };
  const done = (result) => {
    if (event !== null) client.emit("query-response", result.rows ?? result.count, event, undefined);
    return result.rows ? result : result.count;
  };
  const failed = (error) => {
    let handled;
    try {
      handled = driver.handleError(error, { settings, inTransaction: Boolean(db.isTransaction) });
    } catch (clearer) {
      if (event !== null) client.emit("query-error", clearer, event);
      throw clearer;
    }
    if (handled === "retry") return undefined;
    error.message = `${client.config?.compileSqlOnError === false ? sql : formatSql(client, sql, values, settings.dialect)} - ${error.message}`;
    if (event !== null) client.emit("query-error", error, event);
    throw error;
  };
  if (driver.sync) {
    let result;
    try {
      result = driver.run(connection, sql, values, context);
    } catch (error) {
      return failed(error);
    }
    return done(result);
  }
  return driver.run(connection, sql, values, context).then(done, failed);
}

/** The SQL with its values written in, as Knex puts it in an error message. */
function formatSql(client, sql, values, dialect) {
  if (dialect !== "sqlite" || typeof client._escapeBinding !== "function") return sql;
  let index = 0;
  return sql.replace(/\?/g, (match) => (index < values.length ? client._escapeBinding(values[index++], {}) : match));
}
