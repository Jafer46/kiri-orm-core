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
 * The `nulls` argument for Knex's orderBy(), or undefined when the database already sorts NULLs that
 * way, or the column can't hold any (required fields, primary keys). On SQLite Knex emulates it with
 * an `(col is null)` sort key, which keeps SQLite from using an index for the ORDER BY - so it is
 * only added where NULLs can actually appear.
 */
export declare function nullsClause(query: any, field: any, direction: any, nulls: any): any;
/**
 * query.orderBy(column, direction) with a NULLS FIRST/LAST rule. Not Knex's own `nulls` argument on
 * SQLite: there Knex replaces the column's ordering with the `(col is null)` key alone, so rows come
 * back sorted by nullness only. SQLite gets both keys explicitly; Postgres its native clause.
 */
export declare function orderWithNulls(query: any, column: any, direction: any, nulls: any): any;
