import { ValidationError } from "../crud/errors.js";

/**
 * Object filters with operators (since 0.4.0): the shorthand for a domain, compiled into one.
 *
 *   { amount: { gt: 100 }, state: { in: ["draft", "sent"] }, title: { ilike: "%report%" } }
 *   // = [["amount", ">", 100], ["state", "in", ["draft", "sent"]], ["title", "ilike", "%report%"]]
 *
 *   { views: { gte: 10, lt: 100 } }                      several operators on one field: ANDed
 *   { "author.name": "Ann", "meta.city": "Nairobi" }     relation and JSON paths, as in domains
 *   { comments: { has: { likes: { gt: 5 } } } }         related rows, the inner filter written the same way
 *
 * Domains stay what everything compiles to; this only spells them as objects. A value is read as
 * operators when it is a plain object whose keys are all operator names - any other value, an
 * object included, is compared for equality as before. Two exceptions keep values meaning what they
 * did: a JSON field's value is always the JSON itself (`{ meta: { gt: 5 } }` is that JSON; use a
 * path, `{ "meta.n": { gt: 5 } }`), and an object mixing operator names with other keys is refused
 * rather than guessed at.
 */
export const FILTER_OPERATORS = Object.freeze({
  eq: "=",
  ne: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  in: "in",
  notIn: "not in",
  between: "between",
  like: "like",
  notLike: "not like",
  ilike: "ilike",
  notIlike: "not ilike",
  contains: "contains",
  has: "has",
  hasNone: "has none",
});

const isPlainObject = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** The operators of `value` as [key, op] pairs, or null when `value` is an ordinary value. */
function operatorsOf(model, key, value) {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  const field = Object.prototype.hasOwnProperty.call(model.fields, key) ? model.fields[key] : undefined;
  if (field?.type === "json") return null; // the JSON value itself
  const known = keys.filter((k) => Object.prototype.hasOwnProperty.call(FILTER_OPERATORS, k));
  if (known.length === 0) return null; // an object value (a custom field type's), compared as before
  if (known.length !== keys.length || keys.length === 0) {
    const unknown = keys.filter((k) => !known.includes(k));
    throw new ValidationError(model.name, {
      [key]: [`unknown filter operator(s) ${unknown.map((k) => `"${k}"`).join(", ")}. Use: ${Object.keys(FILTER_OPERATORS).join(", ")}`],
    });
  }
  return keys.map((k) => [k, FILTER_OPERATORS[k]]);
}

/**
 * True when an object filter needs to become a domain: it uses operators, or names a path
 * (`"author.name"`). A plain `{ field: value }` filter stays as it is - the direct SQL path and
 * Knex's object where read it without parsing a domain.
 */
export function objectFilterNeedsDomain(model, filter) {
  if (!filter || Array.isArray(filter)) return false;
  // Runs on every filtered call, a document's save by id included: no allocation, and a plain value
  // (the usual case) is settled without looking further.
  for (const key in filter) {
    if (!Object.prototype.hasOwnProperty.call(filter, key)) continue;
    if (key.includes(".")) return true;
    const value = filter[key];
    if (value !== null && typeof value === "object" && operatorsOf(model, key, value) !== null) return true;
  }
  return false;
}

/**
 * An object filter as the equivalent domain (a list of leaves, ANDed). Every caller that turns an
 * object filter into domain terms goes through here, so the shorthand means the same everywhere.
 *
 * @param {object} model - the model the filter is on (to know its JSON fields and relations)
 * @param {Record<string, unknown>} filter
 * @param {import('../models/registry.js').ModelRegistry} [modelRegistry] - for `has` written as an object
 * @returns {unknown[]}
 */
export function objectFilterToDomain(model, filter, modelRegistry) {
  const terms = [];
  for (const [key, value] of Object.entries(filter ?? {})) {
    const operators = operatorsOf(model, key, value);
    if (operators === null) {
      terms.push([key, "=", value]);
      continue;
    }
    for (const [name, op] of operators) {
      let operand = value[name];
      if ((op === "has" || op === "has none") && isPlainObject(operand)) {
        // The related rows' filter, written as an object too.
        const relation = model.relations?.[key];
        const related = relation?.model && modelRegistry ? modelRegistry.getModel(relation.model) : null;
        operand = related ? objectFilterToDomain(related, operand, modelRegistry) : Object.entries(operand).map(([f, v]) => [f, "=", v]);
      }
      if ((op === "has" || op === "has none") && operand === true) operand = [];
      terms.push([key, op, operand]);
    }
  }
  return terms;
}

/** True when `value` (one field's value in an object filter) uses operators - for callers that need plain values. */
export function usesOperators(model, key, value) {
  return operatorsOf(model, key, value) !== null;
}
