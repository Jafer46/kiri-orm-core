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
export declare const FILTER_OPERATORS: Readonly<{
    eq: "=";
    ne: "!=";
    gt: ">";
    gte: ">=";
    lt: "<";
    lte: "<=";
    in: "in";
    notIn: "not in";
    between: "between";
    like: "like";
    notLike: "not like";
    ilike: "ilike";
    notIlike: "not ilike";
    contains: "contains";
    has: "has";
    hasNone: "has none";
}>;
/**
 * True when an object filter needs to become a domain: it uses operators, or names a path
 * (`"author.name"`). A plain `{ field: value }` filter stays as it is - the direct SQL path and
 * Knex's object where read it without parsing a domain.
 */
export declare function objectFilterNeedsDomain(model: any, filter: any): boolean;
/**
 * An object filter as the equivalent domain (a list of leaves, ANDed). Every caller that turns an
 * object filter into domain terms goes through here, so the shorthand means the same everywhere.
 *
 * @param {object} model - the model the filter is on (to know its JSON fields and relations)
 * @param {Record<string, unknown>} filter
 * @param {import('../models/registry.js').ModelRegistry} [modelRegistry] - for `has` written as an object
 * @returns {unknown[]}
 */
export declare function objectFilterToDomain(model: object, filter: Record<string, unknown>, modelRegistry?: import('../models/registry.js').ModelRegistry): unknown[];
/** True when `value` (one field's value in an object filter) uses operators - for callers that need plain values. */
export declare function usesOperators(model: any, key: any, value: any): boolean;
