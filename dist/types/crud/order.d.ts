/**
 * Normalizes `orderBy` into `[{ field, direction }]`, validating field names.
 *
 * Accepted forms (all interchangeable):
 *   "title"                          ascending
 *   "-title"                         descending (leading minus)
 *   ["title", "-createdAt"]          several keys, in priority order
 *   [["title", "desc"]]              [field, direction] pairs
 *   { field: "title", direction: "desc" }   (also inside an array)
 *
 * Only stored fields can be ordered by - computed fields have no column.
 *
 * @param {object} model
 * @param {unknown} orderBy
 * @returns {Array<{ field: string, direction: "asc"|"desc" }>}
 */
export declare function normalizeOrderBy(model: object, orderBy: unknown): Array<{
    field: string;
    direction: "asc" | "desc";
}>;
/**
 * The shape half of normalizeOrderBy(): turns every accepted spelling of `orderBy`
 * (`"-views"`, `["title", "desc"]`, `["a", "-b"]`, `{ field, direction }`, a list of
 * those) into `[{ field, direction }]`, rejecting a malformed entry, a bad direction or a
 * repeated field via `fail(message)`. It does NOT check that a field exists - the caller
 * knows what can be sorted (an ordinary query: model fields; an aggregate: group keys and
 * aggregate aliases).
 *
 * @param {unknown} orderBy
 * @param {(message: string) => never} fail
 * @returns {Array<{ field: string, direction: "asc"|"desc" }>}
 */
export declare function parseOrderBy(orderBy: unknown, fail: (message: string) => never): Array<{
    field: string;
    direction: "asc" | "desc";
}>;
/**
 * Validates `limit` / `offset`: non-negative integers when given.
 */
export declare function validatePaging(model: any, { limit, offset }: {
    limit: any;
    offset: any;
}): void;
/**
 * The validated sort keys of a find(), with the primary key appended as the final tie-breaker
 * whenever the caller orders or skips rows (see applyOrderAndPaging()). Validates limit/offset too.
 *
 * @returns {Array<{ field: string, direction: "asc"|"desc", nulls?: "first"|"last" }>}
 */
export declare function resolveOrder(model: any, { orderBy, limit, offset }: {
    limit: any;
    offset: any;
    orderBy: any;
}): Array<{
    field: string;
    direction: "asc" | "desc";
    nulls?: "first" | "last";
}>;
/**
 * Applies ordering and paging to a Knex query builder.
 *
 * Pages are only stable if the order is total, so whenever the caller
 * orders or skips rows, the primary key is appended as a final
 * tie-breaker (unless it is already in the list). A bare `limit` with no
 * `orderBy` and no `offset` stays exactly as it always was: unordered.
 *
 * @returns {import('knex').Knex.QueryBuilder}
 */
export declare function applyOrderAndPaging(query: any, model: any, { orderBy, limit, offset }: {
    limit: any;
    offset: any;
    orderBy: any;
}): import('knex').Knex.QueryBuilder;
/**
 * Where NULLs sort (since 0.4.0, the same on both databases): `nulls` if given, else last ascending
 * and first descending - Postgres' own order. Returns the SQL to append after the direction
 * (" nulls last" / " nulls first"), or "" when the database already sorts NULLs that way or the
 * column can't hold any (required fields, primary keys), so Postgres statements stay as they were.
 *
 * Both databases write it natively. SQLite (3.30+, which every supported better-sqlite3 bundles)
 * still reads an index in order with NULLS LAST; Knex's own emulation on SQLite, an extra
 * `(col IS NULL)` sort key, made it sort the whole table instead (11 ms vs 7 µs for 20 of 300,000
 * rows) - which is why 0.2.0 had left the order to each database.
 *
 * @param {"sqlite"|"postgres"|string} dialect
 * @param {object|null} field - the field definition, or null for the primary key
 * @param {"asc"|"desc"} direction
 * @param {"first"|"last"} [nulls]
 */
export declare function nullsSql(dialect: "sqlite" | "postgres" | string, field: object | null, direction: "asc" | "desc", nulls?: "first" | "last"): string;
/** The dialect of a Knex query builder or connection, as nullsSql() takes it. */
export declare function dialectOfQuery(query: any): "postgres" | "sqlite";
/** query.orderBy(column, direction), with the NULL placement nullsSql() gives (written natively). */
export declare function orderColumn(query: any, column: any, direction: any, field: any, nulls: any): any;
