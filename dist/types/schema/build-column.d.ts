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
export declare function buildColumn(table: import('knex').Knex.CreateTableBuilder, columnName: string, field: import('../fields/define-field.js').FieldDescriptor, registry?: import('./column-builder-registry.js').ColumnBuilderRegistry): import('knex').Knex.ColumnBuilder;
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
export declare function storedDefault(sqliteOrTable: boolean | import('knex').Knex.CreateTableBuilder, field: import('../fields/define-field.js').FieldDescriptor): {} | null | undefined;
