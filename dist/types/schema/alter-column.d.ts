/**
 * The column options a migration can change in place (since 0.2.0), compared between a field's
 * recorded descriptor and its current one. Everything else about a column is either its type
 * (never auto-migrated) or JS-side only (validation, casting).
 *
 * @param {import('../fields/define-field.js').FieldDescriptor} field
 */
export declare function columnOptions(field: import('../fields/define-field.js').FieldDescriptor): {
    required: boolean;
    unique: boolean;
    index: boolean;
    default: {} | null;
    maxLength: any;
    values: any[] | null;
};
/** The names of the options that differ between two descriptors of the same field. */
export declare function changedColumnOptions(from: any, to: any): string[];
/**
 * Changes one column from field descriptor `from` to `to`: NOT NULL, DEFAULT, varchar length,
 * an enum's allowed values (its CHECK), and the column's single-field unique / index. Used by
 * generated migrations (the `alterColumn` helper), because Knex's own `.alter()` can't do this on
 * either database: on Postgres it emits invalid SQL for an enum, and on SQLite it keeps the old
 * CHECK next to the new one.
 *
 * - Postgres: plain ALTER COLUMN / constraint statements, in place.
 * - SQLite: the table is rebuilt with only this column's definition replaced (create a copy, copy
 *   the rows, drop, rename, recreate the indexes). Foreign key enforcement must be off for that
 *   (SQLite would otherwise run ON DELETE actions for the dropped table) - it is inside the
 *   migration runner's transaction. Called outside a transaction, this turns it off around its
 *   own transaction and checks the foreign keys before committing.
 *
 * Making a column required with a static default first fills existing NULLs with the default;
 * otherwise a constraint the existing rows break (NULLs, duplicates, an enum value no longer
 * allowed, text longer than the new length on Postgres) fails the statement, and the migration
 * rolls back.
 *
 * @param {import('knex').Knex} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {import('../fields/define-field.js').FieldDescriptor} from
 * @param {import('../fields/define-field.js').FieldDescriptor} to
 * @param {import('./column-builder-registry.js').ColumnBuilderRegistry} [registry]
 */
export declare function alterColumn(db: import('knex').Knex, tableName: string, columnName: string, from: import('../fields/define-field.js').FieldDescriptor, to: import('../fields/define-field.js').FieldDescriptor, registry?: import('./column-builder-registry.js').ColumnBuilderRegistry): Promise<void>;
/** Splits a CREATE TABLE body at its top-level commas, respecting quotes and parentheses. */
export declare function splitTopLevel(body: any): any[];
