/**
 * A leaf's value as bound: cast and in storage form (see filterValue()). `computed` leaves keep the
 * 0.2.0 conversion: their value goes to the field's search(), not to a column.
 */
export declare function castLeafValue(field: any, fieldName: any, op: any, value: any, fieldTypeRegistry: any, { computed }?: {
    computed?: boolean | undefined;
}): any;
/**
 * Compiles a domain array into a function suitable for
 * `queryBuilder.where(compileDomain(model, domain))`. Field names are
 * validated against the model's registered fields at compile time
 * (before any query runs), and each leaf's value is cast through the
 * field's type the same way Repository's plain-object filters are
 * (Phase 5) - so `["id", "=", "1"]` and `{ id: "1" }` behave
 * identically.
 *
 * A field name containing a `.` (e.g. `"tags.name"`) traverses a
 * relation instead of naming a plain column - see
 * compileRelationLeaf() for exactly how that compiles. This requires
 * `modelRegistry` to resolve the relation's target model; omit it and
 * a plain (non-relation) domain still works exactly as before.
 *
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {unknown[]} domain
 * @param {import('../fields/registry.js').FieldTypeRegistry} [fieldTypeRegistry]
 * @param {import('../models/registry.js').ModelRegistry} [modelRegistry]
 * @returns {(qb: import('knex').Knex.QueryBuilder) => void}
 */
export declare function compileDomain(model: import('../models/define-model.js').ModelDescriptor, domain: unknown[], fieldTypeRegistry?: import('../fields/registry.js').FieldTypeRegistry, modelRegistry?: import('../models/registry.js').ModelRegistry): (qb: import('knex').Knex.QueryBuilder) => void;
/**
 * Like compileDomain(), for an AST that has already been parsed (see parseDomain()).
 * Aggregate queries need this: they parse once, split the tree into WHERE and HAVING
 * halves, then compile the WHERE half.
 *
 * @param {import('./parse.js').DomainNode} ast
 */
export declare function compileParsedDomain(model: any, ast: import('./parse.js').DomainNode, fieldTypeRegistry?: import("../fields/registry.js").FieldTypeRegistry, modelRegistry?: undefined): (qb: import('knex').Knex.QueryBuilder) => void;
/**
 * A `like` / `ilike` pattern in the one form both databases read the same way (since 0.2.0):
 * `%` is any run of characters, `_` any one, and a backslash makes the next character literal -
 * `\\%` is a percent sign, `\\\\` a backslash. That is Postgres' rule (its default LIKE escape);
 * SQLite gets it through likeToGlob() and an explicit `ESCAPE '\\'`. A backslash before any other
 * character is dropped (`\\t` means `t` on both), and a pattern ending in a lone backslash is refused.
 */
export declare function likePattern(pattern: any, fieldName?: string): string;
/** A LIKE pattern (see likePattern()) as the equivalent GLOB pattern, other characters literal. */
export declare function likeToGlob(pattern: any): string;
