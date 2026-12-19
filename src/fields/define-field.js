import { InvalidFieldDefinitionError } from "./errors.js";
import { defaultFieldTypeRegistry } from "./default-registry.js";

/**
 * @typedef {Object} FieldDescriptor
 * @property {string} type
 * @property {boolean} required
 * @property {boolean} unique
 * @property {boolean} index
 * @property {unknown|(() => unknown)} [default]
 * @property {...unknown} [typeSpecificOptions]
 */

/**
 * Defines a single field descriptor: a plain, serializable object
 * describing a piece of data (its type, constraints, and default).
 * This is the runtime "type system" the project uses instead of
 * TypeScript - the object itself is both the schema and the contract
 * that validateValue()/castValue() enforce at runtime.
 *
 * Fields are frozen shallowly so accidental in-place mutation (e.g.
 * `field.required = true` after the fact) fails loudly instead of
 * silently drifting from what was registered.
 *
 * @param {Partial<FieldDescriptor> & { type: string }} options
 * @param {import('./registry.js').FieldTypeRegistry} [registry]
 * @returns {Readonly<FieldDescriptor>}
 */
/** Field types a generated column may have (since 0.4.0). */
export const GENERATED_TYPES = ["char", "text", "integer", "float", "boolean"];

export function defineField(options, registry = defaultFieldTypeRegistry) {
  if (!options || typeof options !== "object") {
    throw new InvalidFieldDefinitionError("Field definition must be an object");
  }
  if (typeof options.type !== "string" || !options.type) {
    throw new InvalidFieldDefinitionError("Field definition requires a `type` string");
  }

  if (options.search !== undefined || options.depends !== undefined) {
    throw new InvalidFieldDefinitionError(
      "`search` and `depends` only apply to computed fields. Add a `compute` function to make this one computed, or remove them."
    );
  }

  // Throws a descriptive error (with the list of known types) if
  // `options.type` isn't registered.
  const typeDef = registry.get(options.type);

  const field = {
    required: false,
    unique: false,
    index: false,
    ...options,
  };

  // Since 0.4.0: a rule of its own (returns string[]), a value for writes that change the row, and
  // the optimistic-locking marker the model's `version` option sets.
  for (const key of ["validate", "onUpdate"]) {
    if (options[key] !== undefined && typeof options[key] !== "function") {
      throw new InvalidFieldDefinitionError(`\`${key}\` must be a function`);
    }
  }
  if (options.version !== undefined && options.version !== false) {
    if (options.version !== true || options.type !== "integer") {
      throw new InvalidFieldDefinitionError("`version: true` marks an integer field kiri keeps for optimistic locking (use the model's `version` option)");
    }
  }

  // A column the database computes (since 0.4.0): read-only in kiri. See schema/build-column.js.
  if (options.generated !== undefined) {
    const g = options.generated;
    const valid = typeof g === "string" ? g.trim() !== "" : g && typeof g === "object" && typeof g.sqlite === "string" && typeof g.postgres === "string";
    if (!valid) throw new InvalidFieldDefinitionError("`generated` must be a SQL expression, or { sqlite, postgres } with one for each database");
    if (!GENERATED_TYPES.includes(options.type)) {
      throw new InvalidFieldDefinitionError(`\`generated\` works on ${GENERATED_TYPES.join(", ")} fields (got ${options.type})`);
    }
    for (const key of ["default", "onUpdate", "validate", "required", "version", "softDelete"]) {
      if (options[key] !== undefined && options[key] !== false) {
        throw new InvalidFieldDefinitionError(`a generated field gets its value from the database, so it can't have \`${key}\``);
      }
    }
  }

  if (options.softDelete !== undefined && options.softDelete !== false) {
    if (options.softDelete !== true || options.type !== "datetime") {
      throw new InvalidFieldDefinitionError("`softDelete: true` marks the datetime field soft delete uses (use the model's `softDelete` option)");
    }
  }

  if (typeof typeDef.validateOptions === "function") {
    const errors = typeDef.validateOptions(field);
    if (errors.length > 0) {
      throw new InvalidFieldDefinitionError(
        `Invalid options for field type "${options.type}": ${errors.join("; ")}`
      );
    }
  }

  return Object.freeze(field);
}
