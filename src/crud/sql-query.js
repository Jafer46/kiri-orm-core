import { fromRows } from "./row-mapping.js";
import { isSqlFragment, renderSql, sqlDialectOf } from "./sql.js";
import { expandSelect } from "./select.js";
import { exactIntegersOn } from "./exact-integers.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { isPostgres } from "./sequence.js";
import { dialectOfClient } from "../fields/storage.js";
import { eagerLoad } from "../relations/eager-load.js";
import { normalizeWith } from "../relations/with-spec.js";

/**
 * `Model.query(sql\`...\`, { with })` (since 0.4.0): a hand-written query whose rows come back as
 * the model's documents, cast exactly as find() casts them.
 *
 * - Columns are matched to fields by column name. A row that lacks some of the model's columns is
 *   a partial document, like one read with `select`: only the computed fields whose dependencies
 *   it holds are defined, and saving it writes only fields it holds and you changed.
 * - Any other column (`count(c.id) as comment_count`) is kept on the document, read-only and
 *   uncast, under its camelCased name (`commentCount`). It is never saved. A name that would hide a
 *   field, computed field or relation of the model is refused: alias it.
 * - The primary key column must be in the result - a document is saved, deleted and identity-mapped
 *   by it.
 * - The SQL runs exactly as written: default scopes and soft delete are not added to it.
 */
export const QUERY_OPTIONS = new Set(["with", "trx"]);

/** Columns that aren't fields, per record: their names, so a reused (identity-mapped) document gets them too. */
export const EXTRA_COLUMNS = Symbol("kiri.extraColumns");

export function assertQueryArgs(model, fragment, options) {
  if (!isSqlFragment(fragment)) {
    throw new TypeError(
      `${model.name}.query() takes an sql fragment: query(sql\`select * from ${model.tableName} where ...\`) - ` +
        `import { sql } from "@kiri-orm/core". A plain string would put its values into the SQL unbound.`
    );
  }
  for (const key of Object.keys(options ?? {})) {
    if (!QUERY_OPTIONS.has(key)) {
      throw new TypeError(
        `${model.name}.query(): unknown option "${key}". It takes { with, trx }; filtering, ordering and paging belong in the SQL.`
      );
    }
  }
}

/**
 * @param {{ conn: import('knex').Knex, model: object, fragment: object, options: object,
 *   fieldTypeRegistry: object, modelRegistry: object|null, documents: boolean }} args
 */
export async function runSqlQuery({ conn, model, fragment, options, fieldTypeRegistry, modelRegistry, documents }) {
  const tree = options.with ? normalizeWith(model, requireRegistry(modelRegistry, model), options.with, fieldTypeRegistry) : new Map();
  const { text, bindings } = renderSql(fragment, sqlDialectOf(conn));
  let query = conn.raw(text, bindings);
  if (exactIntegersOn(conn, model)) query = query.options({ safeIntegers: true });
  const result = await query;

  const { rows, columns } = resultRows(result, conn);
  const fieldByColumn = new Map(Object.entries(model.columns).map(([field, column]) => [column, field]));
  const present = new Set();
  const extras = [];
  for (const column of columns) {
    const field = fieldByColumn.get(column);
    if (field !== undefined) present.add(field);
    else extras.push([column, extraName(model, column)]);
  }
  const key = primaryKeyOf(model);
  if (columns.length > 0 && key !== null && !present.has(key)) {
    throw new TypeError(
      `${model.name}.query(): the result has no "${model.columns[key]}" column. A document needs its primary key ` +
        `(to be saved, deleted and loaded with \`with\`) - select it, or read plain rows with the connection instead.`
    );
  }

  const allFields = Object.keys(model.fields).every((name) => present.has(name));
  const computed = allFields
    ? null
    : new Set(Object.keys(model.computed ?? {}).filter((name) => [...expandSelect(model, [name]).fields].every((f) => present.has(f))));
  const records = fromRows(model, rows, fieldTypeRegistry, {
    computed,
    jsonParsed: isPostgres(conn),
    dialect: dialectOfClient(conn.client),
    document: documents,
  });

  if (extras.length > 0) {
    for (let i = 0; i < records.length; i++) {
      const values = {};
      for (const [column, name] of extras) values[name] = plainExtra(rows[i][column]);
      setExtras(records[i], values);
    }
  }
  if (tree.size > 0) await eagerLoad(conn, modelRegistry, model, records, tree, fieldTypeRegistry);
  return records;
}

/** Copies a record's extra columns onto the document it became (an identity-mapped one may be another object). */
export function carryExtras(record, doc) {
  if (doc !== record && record?.[EXTRA_COLUMNS]) setExtras(doc, record[EXTRA_COLUMNS]);
  return doc;
}

function setExtras(target, values) {
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(target, name, { value, enumerable: true, writable: false, configurable: true });
  }
  Object.defineProperty(target, EXTRA_COLUMNS, { value: values, enumerable: false, writable: false, configurable: true });
}

function resultRows(result, conn) {
  if (isPostgres(conn)) return { rows: result.rows, columns: result.fields.map((f) => f.name) };
  // better-sqlite3 through Knex: an array of row objects (no column list for an empty result).
  const rows = Array.isArray(result) ? result : [];
  return { rows, columns: rows.length > 0 ? Object.keys(rows[0]) : [] };
}

/** An extra column's name on the document: camelCased; refused if it would hide something of the model. */
function extraName(model, column) {
  const name = column.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  const taken = name in model.fields ? "field" : model.computed?.[name] ? "computed field" : model.relations?.[name] ? "relation" : null;
  if (taken) {
    throw new TypeError(
      `${model.name}.query(): the column "${column}" would be read as "${name}", which is a ${taken} of the model ` +
        `(stored in ${taken === "field" ? `"${model.columns[name]}"` : "no column"}). Give it another alias.`
    );
  }
  return name;
}

/** SQLite read with exact integers gives every integer as a BigInt; an extra one that fits goes back to a number. */
function plainExtra(value) {
  return typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

function requireRegistry(modelRegistry, model) {
  if (!modelRegistry) throw new TypeError(`${model.name}.query() with \`with\` needs a model registry (use client / createModel)`);
  return modelRegistry;
}
