import { ValidationError } from "./errors.js";
import { objectFilterToDomain } from "../domain/object-filter.js";
import { softDeleteFieldOf } from "../models/managed-fields.js";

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
export const SCOPE_OPTIONS = ["withDeleted", "onlyDeleted", "unscoped"];

/** Writes to one row a document stands for: by its id, whatever the scopes. */
export const BY_ID = Object.freeze({ withDeleted: true, unscoped: true });

/** The scope options in `options` (for passing on from one call to the next), or {}. */
export function scopeOptionsOf(options = {}) {
  let picked = null;
  for (const key of SCOPE_OPTIONS) {
    if (options[key] !== undefined) (picked ??= {})[key] = options[key];
  }
  return picked ?? {};
}

/** True when queries on `model` carry conditions of their own (a default scope or soft delete). */
export const isScoped = (model) => model.defaultScope !== undefined || softDeleteFieldOf(model) !== null;

/**
 * The conditions a query on `model` carries, as domain terms to AND with its filter: [] for a model
 * without scopes or soft delete (the common case, decided by two property reads).
 *
 * @param {object} model
 * @param {{ withDeleted?: boolean, onlyDeleted?: boolean, unscoped?: boolean }} [options]
 * @param {object} [modelRegistry] - for an object scope that tests relations (`has`)
 * @returns {unknown[]}
 */
export function scopeTerms(model, options = {}, modelRegistry = undefined) {
  const softField = softDeleteFieldOf(model);
  if (model.defaultScope === undefined && softField === null) {
    if (options.onlyDeleted) refuseOnlyDeleted(model);
    return [];
  }
  const terms = [];
  if (model.defaultScope !== undefined && !options.unscoped) {
    for (const scope of model.defaultScope) {
      const filter = typeof scope === "function" ? scope() : scope;
      if (filter === null || filter === undefined) continue; // a dynamic scope with nothing to add right now
      if (typeof filter !== "object") {
        throw new TypeError(`Model "${model.name}": a defaultScope must be a filter (an object or a domain), or a function returning one; got ${typeof filter}`);
      }
      const domain = Array.isArray(filter) ? filter : objectFilterToDomain(model, filter, modelRegistry);
      if (domain.length > 0) terms.push(domain); // one nested group each: its own |, & and ! stay inside it
    }
  }
  if (softField !== null) {
    if (options.onlyDeleted && options.withDeleted) {
      throw new ValidationError(model.name, { onlyDeleted: ["can't be combined with withDeleted"] });
    }
    if (options.onlyDeleted) terms.push([softField, "!=", null]);
    else if (!options.withDeleted) terms.push([softField, "=", null]);
  } else if (options.onlyDeleted) {
    refuseOnlyDeleted(model);
  }
  return terms;
}

function refuseOnlyDeleted(model) {
  // Answering "everything" here would be the opposite of what was asked.
  throw new ValidationError(model.name, { onlyDeleted: [`model "${model.name}" has no soft delete, so no row is soft-deleted`] });
}

/**
 * `filter` AND the model's scope terms, as a domain - or `filter` itself, untouched, when the model
 * has none (so the fast path and prepared statements of a plain model don't change).
 */
export function scopedFilter(model, filter, options = {}, modelRegistry = undefined) {
  const terms = scopeTerms(model, options, modelRegistry);
  if (terms.length === 0) return filter;
  const base = Array.isArray(filter) ? filter : objectFilterToDomain(model, filter ?? {}, modelRegistry);
  return base.length === 0 ? terms : [base, ...terms];
}
