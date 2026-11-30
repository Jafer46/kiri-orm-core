/**
 * Names of the indexes on `table` (unique constraints included: both databases back them with an
 * index of the constraint's name). Null for a dialect it can't introspect.
 *
 * @param {import('knex').Knex} db
 * @param {string} table
 * @returns {Promise<Set<string>|null>}
 */
export declare function listIndexNames(db: import('knex').Knex, table: string): Promise<Set<string> | null>;
