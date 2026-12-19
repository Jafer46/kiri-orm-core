import { postgresArrayType } from "../fields/types/array.js";
import { ColumnBuilderRegistry } from "./column-builder-registry.js";

/**
 * Each builder only creates the column itself (type-specific shape).
 * Common modifiers - nullable/unique/index/default - are applied
 * uniformly afterward in build-column.js, so builders here don't
 * repeat that logic per type.
 */
export function createDefaultColumnBuilderRegistry() {
  const registry = new ColumnBuilderRegistry();

  registry.register("char", (table, columnName, field) =>
    table.string(columnName, field.maxLength ?? 255)
  );

  registry.register("text", (table, columnName) => table.text(columnName));

  registry.register("integer", (table, columnName) => table.integer(columnName));

  // `double`: an 8-byte float on both databases. Before 0.2.0 this was table.float(), which is a
  // 4-byte `real` on Postgres (about 7 significant digits: 123456.789 read back as 123456.79).
  registry.register("float", (table, columnName) => table.double(columnName));

  registry.register("boolean", (table, columnName) => table.boolean(columnName));

  registry.register("date", (table, columnName) => table.date(columnName));

  registry.register("datetime", (table, columnName) => table.datetime(columnName));

  // `jsonb` on Postgres since 0.2.0 (`json` before): it can be compared, indexed and grouped.
  // SQLite stores either as text.
  registry.register("json", (table, columnName) => table.jsonb(columnName));

  // Exact numbers: numeric(precision, scale) on Postgres; on SQLite, which has no exact decimal
  // type, an integer holding the value scaled by 10^scale (see fields/types/decimal.js).
  registry.register("decimal", (table, columnName, field) =>
    isSqliteTable(table) ? table.bigInteger(columnName) : table.decimal(columnName, field.precision ?? 15, field.scale ?? 2)
  );

  registry.register("uuid", (table, columnName) => table.uuid(columnName));

  // Since 0.4.0. bigint: a 64-bit integer on both (SQLite's INTEGER is 64-bit). time: Postgres'
  // own, text on SQLite (canonical "HH:MM:SS" sorts as text). binary: bytea / blob. array: a native
  // array on Postgres, JSON text on SQLite (fields/types/array.js).
  registry.register("bigint", (table, columnName) => table.bigInteger(columnName));
  registry.register("time", (table, columnName) => (isSqliteTable(table) ? table.text(columnName) : table.time(columnName)));
  registry.register("binary", (table, columnName) => table.binary(columnName));
  registry.register("array", (table, columnName, field) =>
    isSqliteTable(table) ? table.text(columnName) : table.specificType(columnName, postgresArrayType(field))
  );

  registry.register("enum", (table, columnName, field) =>
    table.enu(columnName, field.values)
  );

  return registry;
}

function isSqliteTable(table) {
  return String(table.client?.config?.client ?? table.client?.dialect ?? "").includes("sqlite");
}

export const defaultColumnBuilderRegistry = createDefaultColumnBuilderRegistry();
