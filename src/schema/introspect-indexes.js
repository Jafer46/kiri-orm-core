import { dialectOf } from "./introspect-foreign-keys.js";

/**
 * Names of the indexes on `table` (unique constraints included: both databases back them with an
 * index of the constraint's name). Null for a dialect it can't introspect.
 *
 * @param {import('knex').Knex} db
 * @param {string} table
 * @returns {Promise<Set<string>|null>}
 */
export async function listIndexNames(db, table) {
  const dialect = dialectOf(db);
  if (dialect === "sqlite") {
    const rows = await db.raw("select name from pragma_index_list(?)", [table]);
    return new Set(rows.map((r) => r.name));
  }
  if (dialect === "postgres") {
    const rows = await db("pg_indexes").where({ tablename: table }).whereRaw("schemaname = current_schema()").select("indexname");
    return new Set(rows.map((r) => r.indexname));
  }
  return null;
}
