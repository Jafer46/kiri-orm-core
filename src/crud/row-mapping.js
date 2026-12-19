import { charType } from "../fields/types/char.js";
import { textType } from "../fields/types/text.js";
import { integerType } from "../fields/types/integer.js";
import { floatType } from "../fields/types/float.js";
import { booleanType } from "../fields/types/boolean.js";
import { datetimeType } from "../fields/types/datetime.js";
import { jsonType } from "../fields/types/json.js";
import { newDocument, attachRowSnapshot, layoutFor } from "../uow/entity.js";
import { defaultFieldTypeRegistry } from "../fields/default-registry.js";
import { defineComputedGetters } from "../fields/computed-access.js";

/**
 * Marks a record that was read with a field selection. Non-enumerable and symbol-keyed, so it
 * never shows up in `Object.keys()`, spread or JSON. Carries `{ computed }`, the computed fields
 * that were safe to define on it.
 */
export const PARTIAL = Symbol("partialRecord");

/**
 * Converts a raw DB row (keyed by column name, with driver-native
 * value shapes) into a record keyed by field name, with values run
 * through castValue() so callers always get back the same shapes they
 * put in (Date objects for date/datetime, real objects for json,
 * booleans for boolean) regardless of how a given dialect's driver
 * represents them on the wire.
 *
 * `json` columns need one extra step before casting: SQLite has no
 * native JSON type, so Knex stores it as a text column and the driver
 * hands back a JSON *string*, not the parsed value. Postgres, in
 * contrast, generally hands back an already-parsed object for
 * json/jsonb columns. castValue() alone can't tell these apart
 * (a string is technically valid JSON too), so the string case is
 * parsed here first, before the value ever reaches castValue().
 *
 * That extra parse must only happen where the driver hands back JSON *text*. On Postgres the
 * driver has already parsed the column, so a string there IS the stored value - a JSON string
 * scalar like `"hello"` or `"123"`. Parsing it a second time turned `"123"` into the number 123
 * and made `"hello"` throw, breaking every read of the table (fixed in 0.1.6). Callers inside the
 * ORM pass `jsonParsed: isPostgres(db)`; a caller that omits it gets the SQLite behavior.
 *
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>} row
 * @param {import('../fields/registry.js').FieldTypeRegistry} [fieldTypeRegistry]
 * @param {{ computed?: Set<string>|null, jsonParsed?: boolean }} [options] - `jsonParsed`: the driver already
 *   parsed json columns (Postgres), so a string value is a JSON string, not JSON text. `computed`: which computed fields to define
 *   (default: all). A row read with `select` only defines the ones whose dependencies it carries; the
 *   choice is remembered under PARTIAL so an entity built from the record can make the same one.
 * @returns {Record<string, unknown>}
 */
export function fromRow(model, row, fieldTypeRegistry = defaultFieldTypeRegistry, options = {}) {
  const plan = readPlan(model, fieldTypeRegistry);
  const record = startRecord(options);
  const parseJsonText = !options.jsonParsed;
  for (let i = 0; i < plan.length; i++) {
    const entry = plan[i];
    if (entry.columnName in row) record[entry.fieldName] = readValue(entry, row[entry.columnName], parseJsonText, options.dialect);
  }
  return finishRecord(record, model, options, plan);
}

/**
 * fromRow() for every row of a query, in either shape a query returns (since 0.3.0):
 *
 * - `{ columns, rows }` from a driver adapter (src/driver/): each row an array, one value per
 *   column in `columns` order. Which position holds each field is worked out once for the whole
 *   result, not once per row.
 * - an array of objects keyed by column name, as Knex returns them.
 *
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {{ columns: string[], rows: unknown[][] } | Record<string, unknown>[]} rows
 * @param {import('../fields/registry.js').FieldTypeRegistry} [fieldTypeRegistry]
 * @param {Parameters<typeof fromRow>[3]} [options]
 * @returns {Record<string, unknown>[]}
 */
export function fromRows(model, rows, fieldTypeRegistry = defaultFieldTypeRegistry, options = {}) {
  if (Array.isArray(rows)) return rows.map((row) => fromRow(model, row, fieldTypeRegistry, options));
  const plan = readPlan(model, fieldTypeRegistry);
  const parseJsonText = !options.jsonParsed;
  const { present, layout } = rowShape(rows.columns, plan, model);
  // A document's snapshot is taken straight from its row (since 0.3.0): the row's values for the
  // fields it holds, copied into an array of exactly that size (a driver's row array can be larger
  // than its values, and nothing else of it is kept). The layout - which field sits where - is
  // shared by every row of the result. See createEntity() in uow/entity.js.
  const pending = options.document ? (parseJsonText ? layout.jsonText : layout.jsonParsed) : null;
  const records = new Array(rows.rows.length);
  for (let r = 0; r < rows.rows.length; r++) {
    const row = rows.rows[r];
    const record = startRecord(options);
    for (let i = 0; i < present.length; i += 2) {
      const entry = present[i];
      record[entry.fieldName] = readValue(entry, row[present[i + 1]], parseJsonText, options.dialect);
    }
    if (pending !== null) {
      const values = new Array(present.length / 2);
      for (let i = 0; i < present.length; i += 2) values[i / 2] = row[present[i + 1]];
      attachRowSnapshot(record, values, pending);
    }
    records[r] = finishRecord(record, model, options, plan);
  }
  return records;
}

// column list -> read plan -> its RowShape. A driver adapter hands back the same column list
// array for every run of one prepared statement, so this is worked out once per statement.
const shapesByColumns = new WeakMap();

/**
 * Where each of `plan`'s fields sits in rows with these `columns` - `present` holds
 * [plan entry, column index] pairs - and the snapshot layout of a document read from them, with
 * the two `pending` descriptors attachRowSnapshot() takes (json as text, or parsed).
 */
function rowShape(columns, plan, model) {
  let byPlan = shapesByColumns.get(columns);
  if (!byPlan) shapesByColumns.set(columns, (byPlan = new WeakMap()));
  let shape = byPlan.get(plan);
  if (!shape) {
    const present = [];
    for (const entry of plan) {
      const index = columns.indexOf(entry.columnName);
      if (index !== -1) present.push(entry, index);
    }
    const fields = [];
    for (let i = 0; i < present.length; i += 2) fields.push(present[i].fieldName);
    const layout = layoutFor(model, fields);
    shape = { present, layout: { jsonText: { layout, jsonText: true }, jsonParsed: { layout, jsonText: false } } };
    byPlan.set(plan, shape);
  }
  return shape;
}

/** A new record: a document from the start when it'll become one (see Document in uow/entity.js). */
function startRecord(options) {
  // Giving an object a prototype after creation makes the engine slow on it (since 0.3.0).
  return options.document ? newDocument() : {};
}

/**
 * One stored value as the field's JavaScript value (see fromRow() for the JSON rule).
 *
 * Since 0.3.0 the built-in types read the shape their column normally returns directly - a string
 * for char/text, a whole number for integer, 0/1 for a SQLite boolean, epoch milliseconds for a
 * SQLite datetime - giving exactly what the type's cast() gives for it; anything else still goes
 * through fromStorage() and cast(), so results and errors are unchanged. The one check dropped is
 * json's "is it JSON-serializable" walk over a value just parsed from JSON, which can't fail.
 * enum, uuid, date, decimal and custom types always take the full path.
 */
function readValue(entry, value, parseJsonText, dialect) {
  if (value === null || value === undefined) return value;
  switch (entry.kind) {
    case STRING:
      if (typeof value === "string") return value;
      break;
    case INTEGER:
      if (typeof value === "number" && Number.isInteger(value)) return value;
      break;
    case FLOAT:
      if (typeof value === "number" && Number.isFinite(value)) return value;
      break;
    case BOOLEAN:
      if (value === 1) return true;
      if (value === 0) return false;
      if (typeof value === "boolean") return value;
      break;
    case DATETIME:
      if (typeof value === "number" || value instanceof Date) {
        const date = typeof value === "number" ? new Date(value) : value;
        if (!Number.isNaN(date.getTime())) return date;
      }
      break;
    case JSON_VALUE:
      return parseJsonText && typeof value === "string" ? JSON.parse(value) : value;
  }
  const { field, typeDef } = entry;
  // A statement read with exact integers (a model with a bigint field on SQLite, crud/exact-integers.js)
  // gives every integer as a BigInt: back to a number for the fields that hold numbers.
  if (typeof value === "bigint" && field.type !== "bigint") value = Number(value);
  if (entry.isJson && parseJsonText && typeof value === "string") value = JSON.parse(value);
  if (dialect && typeDef.fromStorage) value = typeDef.fromStorage(field, value, dialect);
  if (value !== null && value !== undefined) value = typeDef.cast(field, value);
  return value;
}

// How readValue() reads each field (see readKind()).
const GENERIC = 0;
const STRING = 1;
const INTEGER = 2;
const FLOAT = 3;
const BOOLEAN = 4;
const DATETIME = 5;
const JSON_VALUE = 6;
const BUILT_IN_KINDS = new Map([
  [charType, STRING],
  [textType, STRING],
  [integerType, INTEGER],
  [floatType, FLOAT],
  [booleanType, BOOLEAN],
  [datetimeType, DATETIME],
  [jsonType, JSON_VALUE],
]);

/** The built-in type objects themselves only: a custom type registered under "char" is read in full. */
function readKind(typeDef) {
  return BUILT_IN_KINDS.get(typeDef) ?? GENERIC;
}

function finishRecord(record, model, options, plan) {
  if (!plan.hasComputed && !options.computed) return record;
  if (options.computed) {
    Object.defineProperty(record, PARTIAL, { value: { computed: options.computed }, enumerable: false });
  }
  return defineComputedGetters(record, model, options.computed ?? undefined);
}

/**
 * Converts a record keyed by field name into a plain object keyed by
 * column name, ready to hand to Knex's insert()/update(). Assumes
 * values have already been validated/cast by the caller (see
 * prepareWrite()) - this function only renames keys, it does not
 * validate or coerce anything itself.
 *
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>} fieldValues
 * @returns {Record<string, unknown>}
 */
export function toRow(model, fieldValues) {
  const row = {};
  for (const [fieldName, value] of Object.entries(fieldValues)) {
    const columnName = model.columns[fieldName];
    row[columnName] = value;
  }
  return row;
}

/**
 * Per model and field-type registry, what fromRow() needs for each field - resolved once instead
 * of on every value of every row (since 0.2.0). Models and registries are immutable once in use;
 * a model redefined (extendModel) is a new descriptor object and gets its own plan.
 */
const readPlans = new WeakMap();
function readPlan(model, fieldTypeRegistry) {
  let byRegistry = readPlans.get(model);
  if (!byRegistry) readPlans.set(model, (byRegistry = new WeakMap()));
  let plan = byRegistry.get(fieldTypeRegistry);
  if (!plan || plan.version !== fieldTypeRegistry.version) {
    plan = Object.entries(model.fields).map(([fieldName, field]) => ({
      fieldName,
      columnName: model.columns[fieldName],
      field,
      typeDef: fieldTypeRegistry.get(field.type),
      isJson: field.type === "json",
      kind: readKind(fieldTypeRegistry.get(field.type)),
    }));
    plan.version = fieldTypeRegistry.version;
    // Whether records of this model get computed getters at all (since 0.3.0: a model without
    // computed fields skips that step on every row).
    plan.hasComputed = Object.keys(model.computed ?? {}).length > 0;
    byRegistry.set(fieldTypeRegistry, plan);
  }
  return plan;
}
