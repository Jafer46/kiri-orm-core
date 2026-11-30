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
export declare class DialectValue {
    resolve: (dialect: "sqlite" | "postgres") => unknown;
    /** @param {(dialect: "sqlite"|"postgres") => unknown} resolve */
    constructor(resolve: (dialect: "sqlite" | "postgres") => unknown);
}
/** A cast field value in its storage form (a filter binding, a column value to write). */
export declare function toStorage(field: any, value: any, fieldTypeRegistry: any): any;
/** A stored value back to what cast() expects. */
export declare function fromStorage(field: any, value: any, dialect: any, fieldTypeRegistry: any): any;
/** Resolves DialectValues in a list of bindings for `dialect`; anything else passes through. */
export declare function resolveDialectValues(bindings: any, dialect: any): any;
/** "sqlite" | "postgres" for a Knex client (or null for another). */
export declare function dialectOfClient(client: any): "postgres" | "sqlite" | null;
