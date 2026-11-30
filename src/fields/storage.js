/**
 * The form a field value takes in the database, when that differs per database (since 0.2.0).
 *
 * A field type can define:
 * - `toStorage(field, value)` -> the value to bind (often a DialectValue, resolved per database);
 * - `fromStorage(field, value, dialect)` -> the stored value turned back into a field value,
 *   before cast().
 * `decimal` uses both: SQLite stores it as a scaled integer, Postgres as numeric text.
 */

/**
 * A bound value that depends on the database: `resolve(dialect)` returns what to send. Writes and
 * filter values carry these; every connection the ORM instruments resolves them when Knex prepares
 * a query's bindings (dialect/transaction-guard.js), so the code building a query never needs to
 * know which database it will run on.
 */
export class DialectValue {
  /** @param {(dialect: "sqlite"|"postgres") => unknown} resolve */
  constructor(resolve) {
    this.resolve = resolve;
  }
}

/** A cast field value in its storage form (a filter binding, a column value to write). */
export function toStorage(field, value, fieldTypeRegistry) {
  if (value === null || value === undefined) return value;
  const typeDef = fieldTypeRegistry.has(field.type) ? fieldTypeRegistry.get(field.type) : null;
  return typeDef?.toStorage ? typeDef.toStorage(field, value) : value;
}

/** A stored value back to what cast() expects. */
export function fromStorage(field, value, dialect, fieldTypeRegistry) {
  if (value === null || value === undefined || !dialect) return value;
  const typeDef = fieldTypeRegistry.has(field.type) ? fieldTypeRegistry.get(field.type) : null;
  return typeDef?.fromStorage ? typeDef.fromStorage(field, value, dialect) : value;
}

/** Resolves DialectValues in a list of bindings for `dialect`; anything else passes through. */
export function resolveDialectValues(bindings, dialect) {
  if (!Array.isArray(bindings) || !bindings.some((b) => b instanceof DialectValue)) return bindings;
  return bindings.map((b) => (b instanceof DialectValue ? b.resolve(dialect) : b));
}

/** "sqlite" | "postgres" for a Knex client (or null for another). */
export function dialectOfClient(client) {
  const name = String(client?.config?.client ?? client?.dialect ?? "");
  if (name.includes("sqlite")) return "sqlite";
  if (name === "pg" || name.includes("postgres")) return "postgres";
  return null;
}
