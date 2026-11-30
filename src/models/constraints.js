import { InvalidModelDefinitionError } from "./errors.js";

/**
 * Constraints across several fields (since 0.2.0), declared on the model:
 *
 *   constraints: {
 *     unique: [["orgId", "email"]],          // email unique per organisation
 *     index:  [["status", "createdAt"]],     // a composite index for a common filter + sort
 *   }
 *
 * A single-field unique/index stays a field option (`unique: true`, `index: true`).
 * Each entry gets a stable, readable name - `<table>_<columns>_unique` / `_index` - which sync()
 * and migrations use to tell whether it already exists. Postgres limits names to 63 bytes, so a
 * longer one is cut and given a short hash of the full name.
 *
 * @typedef {{ fields: string[], columns: string[], name: string }} ModelConstraint
 * @typedef {{ unique: ModelConstraint[], index: ModelConstraint[] }} ModelConstraints
 */

const KINDS = ["unique", "index"];

/** @returns {ModelConstraints} */
export function defineConstraints(modelName, tableName, input, fields, columns) {
  const result = { unique: [], index: [] };
  if (input === undefined) return result;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidModelDefinitionError(`Model "${modelName}" \`constraints\` must be an object like { unique: [["a", "b"]] }`);
  }
  for (const key of Object.keys(input)) {
    if (!KINDS.includes(key)) {
      throw new InvalidModelDefinitionError(`Model "${modelName}" \`constraints.${key}\` is not supported (use: ${KINDS.join(", ")})`);
    }
  }
  for (const kind of KINDS) {
    const entries = input[kind] ?? [];
    if (!Array.isArray(entries)) {
      throw new InvalidModelDefinitionError(`Model "${modelName}" \`constraints.${kind}\` must be an array of field lists, e.g. [["orgId", "email"]]`);
    }
    const seen = new Set();
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length === 0 || entry.some((f) => typeof f !== "string")) {
        throw new InvalidModelDefinitionError(`Model "${modelName}" \`constraints.${kind}\`: each entry must be a non-empty array of field names, got ${JSON.stringify(entry)}`);
      }
      for (const fieldName of entry) {
        if (!(fieldName in fields)) {
          throw new InvalidModelDefinitionError(
            `Model "${modelName}" \`constraints.${kind}\` names "${fieldName}", which is not a stored field. Known fields: ${Object.keys(fields).join(", ")}`
          );
        }
      }
      if (new Set(entry).size !== entry.length) {
        throw new InvalidModelDefinitionError(`Model "${modelName}" \`constraints.${kind}\` lists a field twice: ${JSON.stringify(entry)}`);
      }
      const key = entry.join(",");
      if (seen.has(key)) continue; // the same constraint from a mixin and the model: one is enough
      seen.add(key);
      const cols = entry.map((f) => columns[f]);
      result[kind].push(Object.freeze({ fields: Object.freeze([...entry]), columns: Object.freeze(cols), name: constraintName(tableName, cols, kind) }));
    }
  }
  return Object.freeze({ unique: Object.freeze(result.unique), index: Object.freeze(result.index) });
}

/** Folds constraint declarations from mixins and extension layers into one. */
export function mergeConstraintInputs(target, input) {
  if (!input) return target;
  for (const kind of KINDS) {
    if (Array.isArray(input[kind])) target[kind] = [...(target[kind] ?? []), ...input[kind]];
  }
  return target;
}

export function constraintName(tableName, columns, kind) {
  const name = `${tableName}_${columns.join("_")}_${kind}`;
  if (name.length <= 63) return name;
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  const suffix = `_${hash.toString(36)}_${kind}`;
  return name.slice(0, 63 - suffix.length) + suffix;
}

/** Adds a model's constraints to a Knex table builder (create or alter). */
export function addConstraints(table, constraints, only = null) {
  for (const c of constraints.unique) if (!only || only.has(c.name)) table.unique([...c.columns], { indexName: c.name });
  for (const c of constraints.index) if (!only || only.has(c.name)) table.index([...c.columns], c.name);
}

/** Adds or drops one stored constraint ({ kind, name, columns }) on a Knex table builder. */
export function addConstraint(table, { kind, name, columns }) {
  if (kind === "unique") table.unique([...columns], { indexName: name });
  else table.index([...columns], name);
}
export function dropConstraint(table, { kind, name, columns }) {
  if (kind === "unique") table.dropUnique([...columns], name);
  else table.dropIndex([...columns], name);
}
