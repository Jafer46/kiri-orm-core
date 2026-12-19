import { defaultColumnBuilderRegistry } from "./default-column-builders.js";
import { decimalType, toScaledInteger } from "../fields/types/decimal.js";
import { dateType } from "../fields/types/date.js";

/**
 * Adds one column to a Knex table builder for the given field, then
 * applies the modifiers common to every field type.
 *
 * Only static defaults become a DB-level DEFAULT clause. Factory
 * function defaults (`default: () => new Date()`) are a JS-side
 * concept for per-record generation (see Phase 1's defaultFor()) and
 * are deliberately NOT translated into SQL here - applying them is a
 * write-path concern for a later phase (the repository/save layer),
 * not a schema concern.
 *
 * @param {import('knex').Knex.CreateTableBuilder} table
 * @param {string} columnName
 * @param {import('../fields/define-field.js').FieldDescriptor} field
 * @param {import('./column-builder-registry.js').ColumnBuilderRegistry} [registry]
 * @returns {import('knex').Knex.ColumnBuilder}
 */
export function buildColumn(table, columnName, field, registry = defaultColumnBuilderRegistry) {
  // The primary key column. An auto-increment integer key is the database's own
  // increments() column (integer + primary + not null); any other key is built
  // normally and then made a real PRIMARY KEY, which already implies unique.
  // `primary` is set by defineModel(). A descriptor without the flag (one recorded
  // before primary keys were declarable) falls back to the old convention: `id`.
  const isPrimary = field.primary === undefined ? columnName === "id" : field.primary === true;
  if (isPrimary) {
    if (field.autoId === "increment") return table.increments(columnName);
    let idColumn = registry.get(field.type)(table, columnName, field).primary();
    if (field.default !== undefined && typeof field.default !== "function") idColumn = idColumn.defaultTo(storedDefault(table, field));
    return idColumn;
  }

  // A generated column (since 0.4.0): the database computes it - STORED on Postgres (the only kind
  // it has), VIRTUAL on SQLite (the only kind ALTER TABLE ADD COLUMN accepts there).
  if (field.generated !== undefined) {
    const sqlite = String(table.client?.config?.client ?? "").includes("sqlite");
    const expression = typeof field.generated === "string" ? field.generated : sqlite ? field.generated.sqlite : field.generated.postgres;
    const sqlType = generatedColumnType(field, sqlite);
    let generated = table.specificType(columnName, `${sqlType} GENERATED ALWAYS AS (${expression}) ${sqlite ? "VIRTUAL" : "STORED"}`);
    if (field.unique) generated = generated.unique();
    if (field.index) generated = generated.index();
    return generated;
  }

  const buildFn = registry.get(field.type);
  let column = buildFn(table, columnName, field);

  column = field.required ? column.notNullable() : column.nullable();
  if (field.unique) column = column.unique();
  if (field.index) column = column.index();
  if (field.default !== undefined && typeof field.default !== "function") {
    column = column.defaultTo(storedDefault(table, field));
  }

  return column;
}

/** The SQL type a generated column is declared with. */
function generatedColumnType(field, sqlite) {
  switch (field.type) {
    case "char":
      return `varchar(${field.maxLength ?? 255})`;
    case "text":
      return "text";
    case "integer":
      return "integer";
    case "float":
      return sqlite ? "real" : "double precision";
    default:
      return "boolean";
  }
}

/**
 * A static default in the column's stored form, for the SQL DEFAULT clause: a decimal as its
 * scaled integer on SQLite; a `date` as "YYYY-MM-DD" and a `datetime` Date as epoch milliseconds
 * on SQLite / ISO text on Postgres - what the ORM itself writes. Before 0.2.0 a Date default went
 * in as its toString() ("Sat Jun 01 2024 ... GMT+0900"): unreadable rows from raw inserts on
 * SQLite, and syncModels() failing on Postgres.
 *
 * @param {boolean|import('knex').Knex.CreateTableBuilder} sqliteOrTable - a table builder, or whether the database is SQLite
 * @param {import('../fields/define-field.js').FieldDescriptor} field
 */
export function storedDefault(sqliteOrTable, field) {
  const sqlite =
    typeof sqliteOrTable === "boolean" ? sqliteOrTable : String(sqliteOrTable.client?.config?.client ?? "").includes("sqlite");
  const value = field.default;
  if (value === null || value === undefined) return value;
  if (field.type === "decimal") {
    const exact = decimalType.cast(field, value);
    return sqlite ? toScaledInteger(exact, field.scale ?? 2) : exact;
  }
  if (field.type === "date") return dateType.cast(field, value);
  if (field.type === "datetime" && value instanceof Date) return sqlite ? value.getTime() : value.toISOString();
  return value;
}
