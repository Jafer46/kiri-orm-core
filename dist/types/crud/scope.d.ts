/**
 * Default scopes and soft delete (since 0.4.0): conditions every query on a model carries unless it
 * says otherwise.
 *
 *   createModel("post", { softDelete: true, defaultScope: { published: true }, ... })
 *   createModel("doc", { mixins: ["tenant"], ... })   // a mixin's scope: defaultScope: () => ({ orgId: currentOrg() })
 *
 * One function decides them, scopeTerms(), and every place that reads or writes rows of a model goes
 * through it: find (and findOne, findById, exists, pluck, paginate, iterate), count / sum / aggregate
 * and reports, updateMany, deleteMany, eager-loaded relations, related rows reached in a filter
 * (`"author.name"`, `has` / `has none`), and to-one / to-many relations inside an aggregate. A soft-
 * deleted row - or a row outside a scope - is therefore missing everywhere, the same way.
 *
 * Per query, on the model queried (not on related models, which keep their own conditions):
 *   withDeleted: true   rows soft-deleted too          onlyDeleted: true   only those
 *   unscoped: true      without the default scopes (soft delete still applies: they are separate,
 *                       so turning off a tenant scope never also brings back deleted rows)
 *
 * A document you hold is saved, deleted and restored by its primary key alone (BY_ID): it was
 * read through the scopes already, and must stay writable when it was read with `withDeleted`.
 */
/** Options that change which rows a query on the model sees. */
export declare const SCOPE_OPTIONS: string[];
/** Writes to one row a document stands for: by its id, whatever the scopes. */
export declare const BY_ID: Readonly<{
    withDeleted: true;
    unscoped: true;
}>;
/** The scope options in `options` (for passing on from one call to the next), or {}. */
export declare function scopeOptionsOf(options?: {}): {};
/** True when queries on `model` carry conditions of their own (a default scope or soft delete). */
export declare const isScoped: (model: any) => boolean;
/**
 * The conditions a query on `model` carries, as domain terms to AND with its filter: [] for a model
 * without scopes or soft delete (the common case, decided by two property reads).
 *
 * @param {object} model
 * @param {{ withDeleted?: boolean, onlyDeleted?: boolean, unscoped?: boolean }} [options]
 * @param {object} [modelRegistry] - for an object scope that tests relations (`has`)
 * @returns {unknown[]}
 */
export declare function scopeTerms(model: object, options?: {
    withDeleted?: boolean;
    onlyDeleted?: boolean;
    unscoped?: boolean;
}, modelRegistry?: object): unknown[];
/**
 * `filter` AND the model's scope terms, as a domain - or `filter` itself, untouched, when the model
 * has none (so the fast path and prepared statements of a plain model don't change).
 */
export declare function scopedFilter(model: any, filter: any, options?: {}, modelRegistry?: undefined): any;
