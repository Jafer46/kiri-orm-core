import { castValue } from "../fields/cast-value.js";
import { defaultFieldTypeRegistry } from "../fields/default-registry.js";
import { isScoped, scopeTerms } from "../crud/scope.js";
import { elementForFilter, postgresArrayType, postgresArrayLiteral } from "../fields/types/array.js";
import { parseDomain } from "./parse.js";
import { DomainValidationError } from "./errors.js";
import { resolveLocalKey } from "../relations/keys.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { toStorage, DialectValue } from "../fields/storage.js";
import { filterValue } from "../fields/filter-value.js";

const OPERATOR_HANDLERS = {
  "=": (qb, column, value) => (value === null ? qb.whereNull(column) : qb.where(column, "=", value)),
  "!=": (qb, column, value) => (value === null ? qb.whereNotNull(column) : qb.where(column, "!=", value)),
  ">": (qb, column, value) => qb.where(column, ">", value),
  ">=": (qb, column, value) => qb.where(column, ">=", value),
  "<": (qb, column, value) => qb.where(column, "<", value),
  "<=": (qb, column, value) => qb.where(column, "<=", value),
  // Postgres: one array parameter (since 0.2.0), so a list of any length is one statement and lists
  // past the 65,535-parameter limit work. Same NULL semantics as IN / NOT IN.
  in: (qb, column, value) => (isPostgresQuery(qb) ? qb.whereRaw("?? = ANY(?)", [column, asArrayBinding(value)]) : qb.whereIn(column, value)),
  "not in": (qb, column, value) => (isPostgresQuery(qb) ? qb.whereRaw("?? <> ALL(?)", [column, asArrayBinding(value)]) : qb.whereNotIn(column, value)),
  // `like` is case-sensitive on both databases since 0.2.0. Postgres' LIKE is; SQLite's ignores
  // case for A-Z, so there the pattern runs as the equivalent GLOB, which doesn't.
  like: (qb, column, value) => (isSqliteQuery(qb) ? qb.whereRaw("?? GLOB ?", [column, likeToGlob(value)]) : qb.where(column, "like", value)),
  // Case-insensitive. Postgres has it built in: ILIKE (since 0.2.0; before, LOWER(col) LIKE LOWER(?),
  // which lower-cased every row it scanned - about 7x slower on an unindexed search, same results).
  // SQLite has no ILIKE, and its lower() only folds A-Z, so there both sides are lower-cased with
  // kiri_lower(), JavaScript's toLowerCase(), registered on connections the ORM creates - "Émile"
  // matches "émile" on both databases. A SQLite Knex instance you built yourself falls back to LOWER().
  ilike: (qb, column, value) => {
    if (!isSqliteQuery(qb)) return qb.whereRaw("?? ILIKE ?", [column, value]);
    const lower = qb.client?.config?.kiriLower ? "kiri_lower" : "LOWER";
    return qb.whereRaw(`${lower}(??) LIKE ${lower}(?) ESCAPE '\\'`, [column, value]);
  },
  // Since 0.4.0. `between` includes both ends, like SQL's. The negations keep SQL's rule for NULL:
  // a row whose column is NULL matches neither `like` nor `not like`.
  between: (qb, column, [low, high]) => qb.whereBetween(column, [low, high]),
  "not like": (qb, column, value) => (isSqliteQuery(qb) ? qb.whereRaw("?? NOT GLOB ?", [column, likeToGlob(value)]) : qb.whereRaw("?? NOT LIKE ?", [column, value])),
  "not ilike": (qb, column, value) => {
    if (!isSqliteQuery(qb)) return qb.whereRaw("?? NOT ILIKE ?", [column, value]);
    const lower = qb.client?.config?.kiriLower ? "kiri_lower" : "LOWER";
    return qb.whereRaw(`${lower}(??) NOT LIKE ${lower}(?) ESCAPE '\\'`, [column, value]);
  },
};

/** Operators that take a pattern rather than a value of the field. */
const PATTERN_OPERATORS = new Set(["like", "ilike", "not like", "not ilike"]);
/** Operators that only apply to a relation (`has`) or a JSON path (`contains`), never a column. */
const RELATION_OPERATORS = new Set(["has", "has none"]);

/**
 * A leaf's value as bound: cast and in storage form (see filterValue()). `computed` leaves keep the
 * 0.2.0 conversion: their value goes to the field's search(), not to a column.
 */
export function castLeafValue(field, fieldName, op, value, fieldTypeRegistry, { computed = false } = {}) {
  // Types whose values only compare as a whole (since 0.4.0): no order, no pattern.
  const allowed = TYPE_OPERATORS[field.type];
  if (allowed && !allowed.includes(op)) {
    throw new DomainValidationError(`Operator "${op}" doesn't apply to ${field.type} field "${fieldName}". Use one of: ${allowed.join(", ")}`);
  }
  if (op === "contains" && field.type === "array") {
    if (value === null || value === undefined) throw new DomainValidationError(`"contains" on "${fieldName}" needs an element value (arrays hold no null)`);
    return elementForFilter(field, value);
  }
  const convert = computed
    ? (v) => toStorage(field, castValue(field, v, fieldTypeRegistry), fieldTypeRegistry)
    : (v) => filterValue(field, op, v, fieldTypeRegistry);
  if (op === "in" || op === "not in") {
    if (!Array.isArray(value)) {
      throw new DomainValidationError(`Operator "${op}" on field "${fieldName}" requires an array value`);
    }
    return value.map((v) => (v === null ? null : convert(v)));
  }
  if (PATTERN_OPERATORS.has(op)) {
    return likePattern(String(value), fieldName); // a pattern, not a field value - don't run it through type coercion
  }
  if (op === "between") {
    if (!Array.isArray(value) || value.length !== 2 || value.some((v) => v === null || v === undefined)) {
      throw new DomainValidationError(`Operator "between" on field "${fieldName}" needs [low, high], two values (both ends included)`);
    }
    return value.map(convert);
  }
  if (RELATION_OPERATORS.has(op)) {
    throw new DomainValidationError(`Operator "${op}" applies to a relation, and "${fieldName}" is a field. Name a relation, e.g. ["comments", "${op}", [["likes", ">", 5]]]`);
  }
  if (op === "contains") {
    throw new DomainValidationError(
      `Operator "contains" applies to a path inside a JSON field (e.g. ["meta.tags", "contains", "urgent"]), and "${fieldName}" is a column`
    );
  }
  if (value === null) return null;
  return convert(value);
}

/**
 * Compiles a leaf on a COMPUTED field by asking the field's `search`
 * function to translate it - Odoo's compute-and-search pattern. Given
 * the operator and the (already type-cast) value, `search` returns a
 * domain over other fields; that domain is compiled in place of the
 * leaf, as one self-contained node, so it combines correctly with
 * whatever '&' / '|' / '!' surrounds it.
 *
 * The returned domain may itself name computed fields (compiled the
 * same way) or traverse relations. `expanding` is the chain of
 * computed fields currently being expanded, so a `search` that
 * (directly or through another) asks about its own field is reported
 * as the cycle it is instead of recursing forever.
 */
function compileComputedLeaf(node, computed, model, fieldTypeRegistry, modelRegistry, expanding, scope) {
  if (typeof computed.search !== "function") {
    throw new DomainValidationError(
      `Field "${node.field}" on model "${model.name}" is computed and can't be used in a domain: ` +
        `give it a \`search(operator, value)\` function that returns a domain over stored fields.`
    );
  }
  const key = `${model.name}.${node.field}`;
  if (expanding.includes(key)) {
    throw new DomainValidationError(`Circular search on computed fields: ${[...expanding, key].join(" -> ")}`);
  }

  const value = castLeafValue(computed, node.field, node.op, node.value, fieldTypeRegistry, { computed: true });
  const domain = computed.search(node.op, value);
  if (!Array.isArray(domain)) {
    throw new DomainValidationError(
      `search() of computed field "${node.field}" on model "${model.name}" must return a domain array ` +
        `(e.g. [["firstName", "=", value]]), got ${domain === null ? "null" : typeof domain}`
    );
  }
  return compileNode(parseDomain(domain), model, fieldTypeRegistry, modelRegistry, [...expanding, key], scope);
}

/**
 * Compiles a leaf whose field is a plain column name on `model` (the
 * common case - no dot in `node.field`), or a computed field, which is
 * expanded via its `search`.
 */
function compilePlainLeaf(node, model, fieldTypeRegistry, modelRegistry, expanding, scope) {
  const field = model.fields[node.field];
  if (!field) {
    const computed = model.computed?.[node.field];
    if (computed) return compileComputedLeaf(node, computed, model, fieldTypeRegistry, modelRegistry, expanding, scope);
    if (model.relations?.[node.field] && RELATION_OPERATORS.has(node.op)) {
      return compileExistence(node, model, model.relations[node.field], fieldTypeRegistry, modelRegistry, expanding, scope);
    }
    if (model.relations?.[node.field]) {
      throw new DomainValidationError(
        `"${node.field}" is a relation on model "${model.name}", not a field - domains can't filter on a ` +
          `relation directly. Name a field on the related model instead, e.g. "${node.field}.id" or ` +
          `"${node.field}.name" (whatever field on the related model you want to match against), or test whether ` +
          `related rows exist: ["${node.field}", "has", [...conditions]] / ["${node.field}", "has none", []].`
      );
    }
    throw new DomainValidationError(
      `Unknown field "${node.field}" in domain for model "${model.name}". ` +
        `Known fields: ${[...Object.keys(model.fields), ...Object.keys(model.computed ?? {})].join(", ") || "(none)"}. ` +
        `Known relations: ${Object.keys(model.relations ?? {}).join(", ") || "(none)"}`
    );
  }
  const column = model.columns[node.field];
  const value = castLeafValue(field, node.field, node.op, node.value, fieldTypeRegistry);
  if (node.op === "contains") return (qb) => arrayContains(qb, column, field, value);
  const handler = OPERATOR_HANDLERS[node.op];
  return (qb) => handler(qb, column, value);
}

/** Operators per type, for types that don't take every operator (since 0.4.0). */
const TYPE_OPERATORS = {
  array: ["=", "!=", "contains"],
  binary: ["=", "!=", "in", "not in"],
};

/**
 * `["tags", "contains", "urgent"]` on an array field (since 0.4.0): the array holds that element.
 * Postgres compares arrays natively (`@>`); SQLite looks through the JSON text with json_each().
 */
function arrayContains(qb, column, field, element) {
  if (isSqliteQuery(qb)) {
    return qb.whereRaw("EXISTS (SELECT 1 FROM json_each(??) AS kiri_e WHERE kiri_e.value = ?)", [column, typeof element === "boolean" ? Number(element) : element]);
  }
  return qb.whereRaw(`?? @> ?::${postgresArrayType(field)}`, [column, postgresArrayLiteral([element])]);
}

/**
 * A polymorphic belongsTo (since 0.4.0) points into a different table per row, so a filter can't
 * follow it into one: refused with what to write instead.
 */
function refusePolymorphicTarget(model, relationName, relation, field) {
  if (!relation.polymorphic || relation.type !== "belongsTo") return;
  const { typeField } = relation.polymorphic;
  throw new DomainValidationError(
    `"${field}" in domain for model "${model.name}": "${relationName}" is polymorphic - each row points into the model ` +
      `its "${typeField}" names - so a filter can't follow it. Filter on "${typeField}" and "${relation.foreignKey}", ` +
      `or from the owner's side (its polymorphic hasMany).`
  );
}

/**
 * A related model's default scope / soft delete as domain terms ([] when it has none), with a guard
 * against two scopes that each reach the other's model forever.
 */
function relatedScopeTerms(relatedModel, modelRegistry, expanding) {
  if (!isScoped(relatedModel)) return [];
  if (expanding.includes(`scope:${relatedModel.name}`)) {
    throw new DomainValidationError(`The default scope of model "${relatedModel.name}" reaches back to itself through relations: ${[...expanding, relatedModel.name].join(" -> ")}`);
  }
  return scopeTerms(relatedModel, {}, modelRegistry);
}

/** relatedScopeTerms() compiled against the related model, or null when it has none. */
function relatedScopeCondition(relatedModel, fieldTypeRegistry, modelRegistry, expanding) {
  const terms = relatedScopeTerms(relatedModel, modelRegistry, expanding);
  if (terms.length === 0) return null;
  return compileNode(parseDomain(terms), relatedModel, fieldTypeRegistry, modelRegistry, [...expanding, `scope:${relatedModel.name}`]);
}

// Each EXISTS subquery names its table `kiri_has_<n>`, numbered within one domain (reset by
// compileDomain()), so the SQL text of a domain is the same every time it is compiled.
let existenceAliases = 0;

/**
 * `["comments", "has", [...conditions]]` / `["comments", "has none", [...]]` (since 0.4.0): whether
 * at least one related row (matching the conditions; `[]` = any) exists, as a correlated
 * EXISTS / NOT EXISTS subquery. Not IN / NOT IN: a NOT IN whose subquery returns a single NULL (a
 * comment with no post) is never true, so "has none" would quietly match nothing.
 *
 * The related table gets an alias of its own, so a relation from a model to itself (a category's
 * `children`) still tells the two apart, and the conditions inside see the alias as their table.
 * `scope` is how the current row's table is named where this runs: the table itself, or the alias
 * of an enclosing `has`.
 */
function compileExistence(node, model, relation, fieldTypeRegistry, modelRegistry, expanding, scope) {
  const relationName = node.field;
  if (!modelRegistry) {
    throw new DomainValidationError(`["${relationName}", "${node.op}", ...] needs a modelRegistry to resolve relation "${relationName}"`);
  }
  if (!Array.isArray(node.value)) {
    throw new DomainValidationError(
      `["${relationName}", "${node.op}", ...] takes a domain over "${relation.model}" as its value ([] for any related row), got ${JSON.stringify(node.value)}`
    );
  }
  refusePolymorphicTarget(model, relationName, relation, relationName);
  const relatedModel = modelRegistry.getModel(relation.model);
  const alias = `kiri_has_${++existenceAliases}`;
  // The related rows that count: those the conditions match and the related model's own default
  // scope / soft delete let through (since 0.4.0) - "has none" ignores a soft-deleted comment.
  const relatedScope = [
    ...relatedScopeTerms(relatedModel, modelRegistry, expanding),
    ...(relation.polymorphic ? [[relation.polymorphic.typeField, "=", model.name]] : []), // an owner's polymorphic relation
  ];
  const conditions = relatedScope.length === 0 ? node.value : node.value.length === 0 ? relatedScope : [node.value, ...relatedScope];
  const inner = compileNode(parseDomain(conditions), relatedModel, fieldTypeRegistry, modelRegistry, relatedScope.length ? [...expanding, `scope:${relatedModel.name}`] : expanding, alias);
  const notExists = node.op === "has none";
  const qualified = (table, column) => `${table}.${column}`;

  let subquery;
  if (relation.type === "belongsTo") {
    const relatedColumn = relatedModel.columns[resolveLocalKey(relation, model, relatedModel)];
    const outerColumn = model.columns[relation.foreignKey];
    subquery = (sub) => sub.select(sub.client.raw("1")).from({ [alias]: relatedModel.tableName })
      .whereRaw("?? = ??", [qualified(alias, relatedColumn), qualified(scope, outerColumn)]).where(inner);
  } else if (relation.type === "hasOne" || relation.type === "hasMany") {
    const outerColumn = model.columns[resolveLocalKey(relation, model, relatedModel)];
    const relatedColumn = relatedModel.columns[relation.foreignKey];
    subquery = (sub) => sub.select(sub.client.raw("1")).from({ [alias]: relatedModel.tableName })
      .whereRaw("?? = ??", [qualified(alias, relatedColumn), qualified(scope, outerColumn)]).where(inner);
  } else {
    // belongsToMany: a pivot row for this row whose other key is a matching related row. The related
    // rows are a separate (uncorrelated) subquery, so their columns can't be confused with the pivot's.
    const relatedKey = primaryKeyOf(relatedModel);
    if (relatedKey === null) {
      throw new DomainValidationError(`Cannot test belongsToMany "${relationName}": related model "${relatedModel.name}" has no primary key`);
    }
    const outerColumn = model.columns[resolveLocalKey(relation, model, relatedModel)];
    const pivot = `${alias}_pivot`;
    subquery = (sub) => sub.select(sub.client.raw("1")).from({ [pivot]: relation.through })
      .whereRaw("?? = ??", [qualified(pivot, relation.foreignKey), qualified(scope, outerColumn)])
      .whereIn(qualified(pivot, relation.otherKey), (related) => {
        related.select(qualified(alias, relatedModel.columns[relatedKey])).from({ [alias]: relatedModel.tableName }).where(inner);
      });
  }
  return (qb) => (notExists ? qb.whereNotExists(function existence() { subquery(this); }) : qb.whereExists(function existence() { subquery(this); }));
}

/**
 * Compiles a leaf whose field traverses a relation, e.g.
 * `"tags.name"` on a `product` model with a `tags` `belongsToMany`
 * relation. Reduces to a subquery regardless of relation type: the
 * outer row is matched by `outerColumn IN (SELECT ... FROM related
 * WHERE <condition>)`, where the inner condition is compiled by
 * recursing into compileNode() against the RELATED model with
 * whatever's left of the path (`restPath`) as its field - which is
 * itself just another leaf, possibly still dotted, handled by the
 * exact same dot-detection this function is called from. That
 * recursion is what makes arbitrary depth
 * (`"items.product.tags.name"`) work without any special-casing per
 * level - each level just asks "does this contain a dot", the same
 * question, against a narrower model each time.
 *
 * `belongsToMany` needs two nested subqueries (pivot, then related)
 * since there's no direct foreign key linking the two tables.
 *
 * @param {import('./parse.js').LeafNode} node
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {import('../fields/registry.js').FieldTypeRegistry} fieldTypeRegistry
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 */
function compileRelationLeaf(node, model, fieldTypeRegistry, modelRegistry, expanding) {
  const [relationName, ...restParts] = node.field.split(".");
  // A path inside a JSON field ("meta.address.city"), since 0.4.0.
  const own = Object.prototype.hasOwnProperty.call(model.fields, relationName) ? model.fields[relationName] : undefined;
  if (own?.type === "json") return compileJsonLeaf(node, model, relationName, restParts);
  if (own) {
    throw new DomainValidationError(
      `"${node.field}" in domain for model "${model.name}": "${relationName}" is a ${own.type} field, and only a ` +
        `relation or a JSON field can be followed by a dotted path`
    );
  }
  const relation = model.relations?.[relationName];

  if (!relation) {
    throw new DomainValidationError(
      `Unknown field or relation "${relationName}" in domain for model "${model.name}" ` +
        `(from "${node.field}"). Known fields: ${Object.keys(model.fields).join(", ") || "(none)"}. ` +
        `Known relations: ${Object.keys(model.relations ?? {}).join(", ") || "(none)"}`
    );
  }
  if (!modelRegistry) {
    throw new DomainValidationError(
      `Domain field "${node.field}" traverses relation "${relationName}", which requires a modelRegistry ` +
        `to resolve. Repository/UnitOfWork instances built via RepositoryFactory, UnitOfWork, or the client ` +
        `facade (createClient) supply this automatically; a bare \`new Repository(db, model)\` does not.`
    );
  }

  const restPath = restParts.join(".");
  if (!restPath) {
    throw new DomainValidationError(
      `Domain field "${node.field}" names a relation but no field on the related model - ` +
        `use e.g. "${relationName}.someField" to filter on a field of the related model`
    );
  }

  refusePolymorphicTarget(model, relationName, relation, node.field);
  const relatedModel = modelRegistry.getModel(relation.model);
  const innerLeaf = { type: "leaf", field: restPath, op: node.op, value: node.value };
  // Compiled EAGERLY, not deferred inside a closure - this is what
  // makes validation (unknown field, unknown relation, missing
  // modelRegistry) fire immediately when compileDomain() is called,
  // at any nesting depth, rather than silently waiting until Knex
  // actually builds the query. A real bug caught by a test written
  // specifically to check this: an earlier version wrapped this in
  // `(qb) => compileNode(...)(qb)`, which deferred the recursive
  // (and therefore validating) call until Knex invoked it - so
  // `["customer.typoField", "=", "x"]` compiled without error and
  // only failed once actually attached to a query via `.where()`.
  const leafCondition = compileNode(innerLeaf, relatedModel, fieldTypeRegistry, modelRegistry, expanding);
  // The related model's own default scope / soft delete (since 0.4.0): a soft-deleted author is no
  // match for "author.name", as it is missing from post.author.
  const scopeCondition = relatedScopeCondition(relatedModel, fieldTypeRegistry, modelRegistry, expanding);
  // An owner's polymorphic hasMany / hasOne (since 0.4.0): only the rows whose type names this model.
  const typeColumn = relation.polymorphic ? relatedModel.columns[relation.polymorphic.typeField] : null;
  const filtered = scopeCondition ? (qb) => qb.where(leafCondition).where(scopeCondition) : leafCondition;
  const innerCondition = typeColumn ? (qb) => qb.where(filtered).where(typeColumn, model.name) : filtered;

  // Each subquery leaves NULL keys out (since 0.4.0). An IN never matches a NULL anyway, but under a
  // `!` the IN becomes NOT IN, and a NOT IN whose list holds a NULL is never true: before,
  // ["!", ["members.age", ">", 40]] matched no team at all once one such member had no team.
  if (relation.type === "belongsTo") {
    const outerColumn = model.columns[relation.foreignKey];
    const relatedColumn = relatedModel.columns[resolveLocalKey(relation, model, relatedModel)];
    return (qb) => {
      qb.whereIn(outerColumn, (subQb) => {
        subQb.select(relatedColumn).from(relatedModel.tableName).where(innerCondition);
        if (relatedColumn !== relatedModel.columns[primaryKeyOf(relatedModel)]) subQb.whereNotNull(relatedColumn); // a primary key is never NULL
      });
    };
  }

  if (relation.type === "hasOne" || relation.type === "hasMany") {
    const outerColumn = model.columns[resolveLocalKey(relation, model, relatedModel)];
    const relatedColumn = relatedModel.columns[relation.foreignKey];
    return (qb) => {
      qb.whereIn(outerColumn, (subQb) => {
        subQb.select(relatedColumn).from(relatedModel.tableName).where(innerCondition).whereNotNull(relatedColumn);
      });
    };
  }

  // belongsToMany - two nested subqueries: pivot, then related.
  const outerColumn = model.columns[resolveLocalKey(relation, model, relatedModel)];
  const relatedKey = primaryKeyOf(relatedModel);
  if (relatedKey === null) {
    throw new DomainValidationError(`Cannot filter through belongsToMany "${node.field.split(".")[0]}": related model "${relatedModel.name}" has no primary key`);
  }
  return (qb) => {
    qb.whereIn(outerColumn, (pivotQb) => {
      pivotQb.select(relation.foreignKey).from(relation.through).whereNotNull(relation.foreignKey).whereIn(relation.otherKey, (relatedQb) => {
        relatedQb.select(relatedModel.columns[relatedKey]).from(relatedModel.tableName).where(innerCondition);
      });
    });
  };
}

const JSON_OPERATORS = new Set(["=", "!=", ">", ">=", "<", "<=", "in", "not in", "between", "like", "ilike", "not like", "not ilike", "contains"]);

/**
 * A leaf on a path inside a JSON field (since 0.4.0): `["meta.address.city", "=", "Nairobi"]`,
 * `["meta.tags", "contains", "urgent"]`. A segment of digits is an array index (`meta.tags.0`).
 *
 * The two databases rank values of different JSON types differently (is the string "abc" greater
 * than 5?), so `=`, `<`, `>`, `between`, `in` and the patterns only ever match a value of the same
 * JSON type as the one given: a number matches numbers (5 and 5.0 alike), a string strings ("5" is
 * not 5), true/false booleans. `!=` and `not in` match any value that is there and isn't equal,
 * whatever its type. A missing key or a JSON null matches neither `=` nor `!=` - as a NULL column
 * matches neither; `= null` matches exactly those, `!= null` everything else.
 *
 * SQLite: json_type() / json_extract() with the path bound as `$."a"."b"[0]`. Postgres: the column as
 * jsonb (a `json` column from before 0.2.0 too), `#>` / `#>>` with the path as bound text[], and the
 * value cast only inside a CASE that has checked its type first - Postgres doesn't promise to
 * evaluate `type = 'number' AND (x)::numeric > 5` left to right, and "abc"::numeric would fail the query.
 */
function compileJsonLeaf(node, model, fieldName, segments) {
  const { op, value } = node;
  const where = `"${node.field}" in domain for model "${model.name}"`;
  if (segments.length === 0 || segments.some((s) => s === "" || s.includes('"'))) {
    throw new DomainValidationError(`${where}: each part of a JSON path must be a non-empty key without double quotes`);
  }
  if (!JSON_OPERATORS.has(op)) {
    throw new DomainValidationError(`${where}: operator "${op}" doesn't apply to a JSON path. Use one of: ${[...JSON_OPERATORS].join(", ")}`);
  }
  const scalar = (v, what) => {
    if (v instanceof Date) throw new DomainValidationError(`${where}: JSON holds no dates; compare with the stored text, e.g. date.toISOString()`);
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) {
      throw new DomainValidationError(`${where}: ${what} must be a string, number, boolean or null, got ${JSON.stringify(v)}`);
    }
    if (typeof v === "number" && !Number.isFinite(v)) throw new DomainValidationError(`${where}: ${what} must be a finite number`);
    return v;
  };
  const ordered = (v) => {
    if (typeof v !== "string" && typeof v !== "number") throw new DomainValidationError(`${where}: "${op}" compares a number or a string, got ${JSON.stringify(v)}`);
    return v;
  };

  let check; // validated now, so a bad domain fails at compile time like every other leaf
  if (op === "in" || op === "not in") {
    if (!Array.isArray(value)) throw new DomainValidationError(`${where}: "${op}" needs an array`);
    check = value.map((v) => scalar(v, "each value"));
  } else if (op === "between") {
    if (!Array.isArray(value) || value.length !== 2) throw new DomainValidationError(`${where}: "between" needs [low, high]`);
    const [low, high] = value.map(ordered);
    if (typeof low !== typeof high) throw new DomainValidationError(`${where}: "between" needs two numbers or two strings`);
    check = [low, high];
  } else if (PATTERN_OPERATORS.has(op)) {
    check = likePattern(String(value), node.field);
  } else if (op === "contains") {
    check = scalar(value, "the value");
    if (check === null) throw new DomainValidationError(`${where}: "contains" needs a value (a string, number or boolean)`);
  } else if (op === "=" || op === "!=") {
    check = scalar(value, "the value");
  } else {
    check = ordered(scalar(value, "the value"));
  }

  const column = model.columns[fieldName];
  return (qb) => {
    const sql = isSqliteQuery(qb) ? sqliteJson(qb, column, segments) : postgresJson(column, segments);
    const { text, bindings } = jsonCondition(sql, op, check);
    return qb.whereRaw(text, bindings);
  };
}

/** SQL pieces for a JSON path on SQLite. Each returns [sql, bindings]. */
function sqliteJson(qb, column, segments) {
  const path = `$${segments.map((s) => (/^\d+$/.test(s) ? `[${s}]` : `."${s}"`)).join("")}`;
  const lower = qb.client?.config?.kiriLower ? "kiri_lower" : "LOWER";
  return {
    dialect: "sqlite",
    type: () => ["json_type(??, ?)", [column, path]],
    value: () => ["json_extract(??, ?)", [column, path]],
    is: (kind) => ({ number: "IN ('integer', 'real')", string: "= 'text'", boolean: "IN ('true', 'false')", array: "= 'array'" })[kind],
    bindValue: (v) => (typeof v === "boolean" ? Number(v) : v),
    booleanValue: () => ["(json_type(??, ?) = 'true')", [column, path]],
    contains: (v) => [
      "EXISTS (SELECT 1 FROM json_each(??, ?) AS kiri_e WHERE kiri_e.type " +
        ({ number: "IN ('integer', 'real')", string: "= 'text'", boolean: typeof v === "boolean" ? `= '${v}'` : "" })[jsonKind(v)] +
        (typeof v === "boolean" ? ")" : " AND kiri_e.value = ?)"),
      typeof v === "boolean" ? [column, path] : [column, path, v],
    ],
    like: (negate, op, pattern) => {
      const insensitive = op.endsWith("ilike");
      if (!insensitive) return [`json_extract(??, ?) ${negate ? "NOT " : ""}GLOB ?`, [column, path, likeToGlob(pattern)]];
      return [`${lower}(json_extract(??, ?)) ${negate ? "NOT " : ""}LIKE ${lower}(?) ESCAPE '\\'`, [column, path, pattern]];
    },
  };
}

/** The same pieces on Postgres (the column read as jsonb). */
function postgresJson(column, segments) {
  const path = `ARRAY[${segments.map(() => "?").join(", ")}]::text[]`;
  return {
    dialect: "postgres",
    type: () => [`jsonb_typeof(??::jsonb #> ${path})`, [column, ...segments]],
    value: (kind) => [kind === "number" ? `(??::jsonb #>> ${path})::numeric` : `(??::jsonb #>> ${path})`, [column, ...segments]],
    is: (kind) => `= '${kind}'`,
    bindValue: (v) => (typeof v === "number" ? String(v) : v),
    booleanValue: () => [`(??::jsonb #>> ${path}) = 'true'`, [column, ...segments]],
    contains: (v) => [
      `(??::jsonb #> ${path}) @> jsonb_build_array(${typeof v === "number" ? "?::numeric" : typeof v === "boolean" ? "?::boolean" : "?::text"})`,
      [column, ...segments, typeof v === "number" ? String(v) : v],
    ],
    like: (negate, op, pattern) => [`(??::jsonb #>> ${path}) ${negate ? "NOT " : ""}${op.endsWith("ilike") ? "ILIKE" : "LIKE"} ?`, [column, ...segments, pattern]],
  };
}

const jsonKind = (v) => (typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string");

/** The WHERE condition for one JSON-path leaf, as raw SQL + bindings. */
function jsonCondition(sql, op, check) {
  const [typeSql, typeBindings] = sql.type();
  const parts = [];
  const bindings = [];
  const add = (text, values) => {
    parts.push(text);
    bindings.push(...values);
  };
  /** CASE WHEN <the value has this JSON type> THEN <condition> ELSE false: never compares across types. */
  const guarded = (kind, body, bodyBindings) => [`CASE WHEN ${typeSql} ${sql.is(kind)} THEN ${body} ELSE ${FALSE(sql)} END`, [...typeBindings, ...bodyBindings]];
  const equals = (v) => {
    const kind = jsonKind(v);
    if (kind === "boolean") {
      const [b, bb] = sql.booleanValue();
      return guarded("boolean", v ? b : `NOT ${b}`, bb);
    }
    const [valueSql, valueBindings] = sql.value(kind);
    return guarded(kind, `${valueSql} = ${placeholder(sql, kind)}`, [...valueBindings, sql.bindValue(v)]);
  };
  const isNull = () => [`${typeSql} IS NULL OR ${typeSql} = 'null'`, [...typeBindings, ...typeBindings]];
  const present = () => [`${typeSql} <> 'null'`, typeBindings]; // NULL (missing) is not <> anything

  switch (op) {
    case "=":
    case "!=": {
      if (check === null) {
        const [text, values] = op === "=" ? isNull() : present();
        add(`(${text})`, values);
        break;
      }
      const [text, values] = equals(check);
      if (op === "=") add(text, values);
      else {
        const [p, pb] = present();
        add(`(${p} AND NOT (${text}))`, [...pb, ...values]);
      }
      break;
    }
    case ">":
    case ">=":
    case "<":
    case "<=": {
      const kind = jsonKind(check);
      const [valueSql, valueBindings] = sql.value(kind);
      add(...guarded(kind, `${valueSql} ${op} ${placeholder(sql, kind)}`, [...valueBindings, sql.bindValue(check)]));
      break;
    }
    case "between": {
      const kind = jsonKind(check[0]);
      const [valueSql, valueBindings] = sql.value(kind);
      add(...guarded(kind, `${valueSql} BETWEEN ${placeholder(sql, kind)} AND ${placeholder(sql, kind)}`, [...valueBindings, ...check.map(sql.bindValue)]));
      break;
    }
    case "in":
    case "not in": {
      const options = check.map((v) => (v === null ? isNull() : equals(v)));
      const any = options.length === 0 ? [FALSE(sql), []] : [options.map(([t]) => `(${t})`).join(" OR "), options.flatMap(([, b]) => b)];
      if (op === "in") add(`(${any[0]})`, any[1]);
      else if (options.length === 0) add(TRUE(sql), []);
      else {
        const [p, pb] = present();
        add(`(${p} AND NOT (${any[0]}))`, [...pb, ...any[1]]);
      }
      break;
    }
    case "like":
    case "ilike":
    case "not like":
    case "not ilike": {
      const [text, values] = sql.like(op.startsWith("not "), op.replace("not ", ""), check);
      add(...guarded("string", text, values));
      break;
    }
    case "contains": {
      const [text, values] = sql.contains(check);
      add(...guarded("array", text, values));
      break;
    }
    default:
      throw new DomainValidationError(`operator "${op}" doesn't apply to a JSON path`);
  }
  return { text: parts.join(" AND "), bindings };
}

const FALSE = (sql) => (sql.dialect === "sqlite" ? "0" : "false");
const TRUE = (sql) => (sql.dialect === "sqlite" ? "1" : "true");
/** Postgres compares numbers as numeric (exact; bound as text), strings as text. */
const placeholder = (sql, kind) => (sql.dialect === "postgres" && kind === "number" ? "?::numeric" : "?");

/**
 * @param {import('./parse.js').DomainNode} node
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {import('../fields/registry.js').FieldTypeRegistry} fieldTypeRegistry
 * @param {import('../models/registry.js').ModelRegistry} [modelRegistry] - only required if the domain traverses a relation
 * @returns {(qb: import('knex').Knex.QueryBuilder) => void}
 */
function compileNode(node, model, fieldTypeRegistry, modelRegistry, expanding = [], scope = model.tableName) {
  if (node.type === "leaf") {
    return node.field.includes(".")
      ? compileRelationLeaf(node, model, fieldTypeRegistry, modelRegistry, expanding)
      : compilePlainLeaf(node, model, fieldTypeRegistry, modelRegistry, expanding, scope);
  }

  if (node.type === "and") {
    if (node.children.length === 0) return (qb) => qb; // empty domain matches everything
    const compiled = node.children.map((child) => compileNode(child, model, fieldTypeRegistry, modelRegistry, expanding, scope));
    return (qb) => {
      qb.where((inner) => {
        for (const fn of compiled) inner.andWhere(fn);
      });
    };
  }

  if (node.type === "or") {
    const compiled = node.children.map((child) => compileNode(child, model, fieldTypeRegistry, modelRegistry, expanding, scope));
    return (qb) => {
      qb.where((inner) => {
        compiled.forEach((fn, i) => (i === 0 ? inner.where(fn) : inner.orWhere(fn)));
      });
    };
  }

  // node.type === "not"
  const compiledChild = compileNode(node.children[0], model, fieldTypeRegistry, modelRegistry, expanding, scope);
  return (qb) => qb.whereNot(compiledChild);
}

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
export function compileDomain(model, domain, fieldTypeRegistry = defaultFieldTypeRegistry, modelRegistry = undefined) {
  const ast = parseDomain(domain);
  existenceAliases = 0;
  return compileNode(ast, model, fieldTypeRegistry, modelRegistry);
}

/**
 * Like compileDomain(), for an AST that has already been parsed (see parseDomain()).
 * Aggregate queries need this: they parse once, split the tree into WHERE and HAVING
 * halves, then compile the WHERE half.
 *
 * @param {import('./parse.js').DomainNode} ast
 */
export function compileParsedDomain(model, ast, fieldTypeRegistry = defaultFieldTypeRegistry, modelRegistry = undefined) {
  existenceAliases = 0;
  return compileNode(ast, model, fieldTypeRegistry, modelRegistry);
}

function isPostgresQuery(qb) {
  return String(qb.client?.config?.client ?? "") === "pg";
}

/** An `in` list as one bound array, its decimal (DialectValue) items resolved when the query is bound. */
function asArrayBinding(list) {
  return list.some((v) => v instanceof DialectValue) ? new DialectValue((dialect) => list.map((v) => (v instanceof DialectValue ? v.resolve(dialect) : v))) : list;
}

function isSqliteQuery(qb) {
  return String(qb.client?.config?.client ?? "").includes("sqlite");
}

/**
 * A `like` / `ilike` pattern in the one form both databases read the same way (since 0.2.0):
 * `%` is any run of characters, `_` any one, and a backslash makes the next character literal -
 * `\\%` is a percent sign, `\\\\` a backslash. That is Postgres' rule (its default LIKE escape);
 * SQLite gets it through likeToGlob() and an explicit `ESCAPE '\\'`. A backslash before any other
 * character is dropped (`\\t` means `t` on both), and a pattern ending in a lone backslash is refused.
 */
export function likePattern(pattern, fieldName = "") {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = pattern[++i];
    if (next === undefined) {
      throw new DomainValidationError(
        `like pattern for "${fieldName}" ends with a lone backslash, which escapes nothing. Write "\\\\\\\\" (two backslashes) for a literal backslash.`
      );
    }
    out += next === "%" || next === "_" || next === "\\" ? `\\${next}` : next;
  }
  return out;
}

/** A LIKE pattern (see likePattern()) as the equivalent GLOB pattern, other characters literal. */
export function likeToGlob(pattern) {
  let glob = "";
  const literal = (char) => (char === "*" || char === "?" || char === "[" ? `[${char}]` : char);
  const chars = [...String(pattern)];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\\" && i + 1 < chars.length) glob += literal(chars[++i]);
    else if (char === "%") glob += "*";
    else if (char === "_") glob += "?";
    else glob += literal(char);
  }
  return glob;
}
