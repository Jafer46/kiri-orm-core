import { defineComputedGetters } from "../fields/computed-access.js";
import { PARTIAL } from "../crud/row-mapping.js";
import { expandSelect } from "../crud/select.js";

/**
 * Symbol-keyed so entity metadata never shows up in Object.keys(),
 * for...in, JSON.stringify(), or spread - the entity looks and
 * behaves exactly like the plain record Repository already returns,
 * with tracking bolted on invisibly rather than requiring a different
 * shape to work with.
 */
export const ENTITY_META = Symbol("entityMeta");

/**
 * The as-loaded snapshot dirty tracking compares against, kept compact (since 0.2.0): a json
 * value is stored as its JSON text and a Date as its epoch milliseconds, so a read costs one
 * `JSON.stringify` per json value instead of two deep clones, and comparing needs no second
 * serialization. Every other field type is a primitive and is stored as-is (primitives can't be
 * mutated in place). A json value JSON can't serialize (a cycle, a BigInt) is kept by reference
 * and compared with ===.
 */
class ByReference {
  constructor(value) {
    this.value = value;
  }
}
const isDateField = (field) => field.type === "date" || field.type === "datetime";

/** @returns {unknown} the snapshot form of `value` */
export function toSnapshot(value, field) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date && isDateField(field)) return value.getTime();
  if (field.type === "json") {
    try {
      return JSON.stringify(value);
    } catch {
      return new ByReference(value);
    }
  }
  return value;
}

/** The snapshot value as a field value again: a fresh Date / parsed json. */
function fromSnapshot(stored, field) {
  if (stored === null || stored === undefined) return stored;
  if (stored instanceof ByReference) return stored.value;
  if (field.type === "datetime" && typeof stored === "number") return new Date(stored);
  if (field.type === "date" && typeof stored === "number") return new Date(stored);
  if (field.type === "json" && typeof stored === "string") return JSON.parse(stored);
  return stored;
}

function equalsSnapshot(value, stored, field) {
  if (stored instanceof ByReference) return value === stored.value;
  if (value === null || value === undefined || stored === null || stored === undefined) return value === stored;
  if (isDateField(field) && (value instanceof Date || typeof stored === "number")) {
    return (value instanceof Date ? value.getTime() : value) === stored;
  }
  if (field.type === "json") {
    try {
      return JSON.stringify(value) === stored;
    } catch {
      return false;
    }
  }
  return value === stored;
}

/**
 * The entity's as-loaded values as a plain object (fresh Dates and json values), e.g. a hook's
 * `ctx.original`. `entity[ENTITY_META].original` returns the same: a copy, so writing to it
 * changes nothing (use markClean()).
 */
export function originalValues(entity) {
  const { snapshot, model } = entity[ENTITY_META];
  const out = {};
  for (const name of Object.keys(snapshot)) out[name] = fromSnapshot(snapshot[name], model.fields[name]);
  return out;
}

/** One as-loaded value (e.g. the primary key a save/delete targets). */
export function originalValue(entity, fieldName) {
  const { snapshot, model } = entity[ENTITY_META];
  return fromSnapshot(snapshot[fieldName], model.fields[fieldName]);
}

/** Whether `fieldName` still holds its as-loaded (last saved) value. */
export function isFieldClean(entity, fieldName) {
  const { snapshot, model } = entity[ENTITY_META];
  return equalsSnapshot(entity[fieldName], snapshot[fieldName], model.fields[fieldName]);
}

/**
 * Undoes, in memory, a save() whose transaction rolled back (since 0.2.0): each saved field goes
 * back to `before` - its value in the database again - both as the document's value and as its
 * snapshot. A field the caller changed again after that save keeps the newer value, and stays
 * dirty against `before`, so the next save() writes it.
 *
 * @param {Record<string, unknown>} entity
 * @param {Record<string, unknown>} before - field name -> value before the save
 */
export function revertSave(entity, before) {
  for (const [fieldName, value] of Object.entries(before)) {
    if (isFieldClean(entity, fieldName)) entity[fieldName] = value;
    markClean(entity, fieldName, value);
  }
}

/** Marks a document whose INSERT was rolled back: it has no row, and save() says why. */
export function markCreateRolledBack(entity) {
  if (entity?.[ENTITY_META]) entity[ENTITY_META].createRolledBack = true;
}

/** Records `value` as the stored value of `fieldName`: the field is clean again. */
export function markClean(entity, fieldName, value) {
  const { snapshot, model } = entity[ENTITY_META];
  snapshot[fieldName] = toSnapshot(value, model.fields[fieldName]);
}

class EntityMeta {
  constructor(snapshot, model, modelName) {
    this.snapshot = snapshot;
    this.model = model;
    this.modelName = modelName;
  }
  /** A copy of the as-loaded values (see originalValues()). */
  get original() {
    const out = {};
    for (const name of Object.keys(this.snapshot)) out[name] = fromSnapshot(this.snapshot[name], this.model.fields[name]);
    return out;
  }
}

/**
 * Turns a plain record into a tracked entity: same enumerable field properties, plus a hidden
 * snapshot of the values as loaded and non-enumerable save()/delete() methods that call whatever
 * `handlers.save`/`handlers.delete` functions the caller supplies.
 *
 * The record itself becomes the entity (since 0.2.0; before, its values were copied onto a new
 * object): every record handed in here is a fresh fromRow() result nothing else holds, and its
 * computed getters already read the record itself. What makes in-place edits visible
 * (`entity.dueDate.setDate(...)`, `entity.meta.tags.push(...)`) is the snapshot: it's taken by
 * value (see toSnapshot), never shares an object with the live record.
 *
 * Decoupled from any particular coordinator: `handlers` just needs `save(entity, options)` and
 * `delete(entity, options)`. UnitOfWork supplies handlers bound to itself, the global API ones
 * closing over the connection and hook registry.
 *
 * @param {Record<string, unknown>} record - a fresh fromRow() result; becomes the entity
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {string} modelName
 * @param {{ save: (entity: object, options?: object) => Promise<unknown>, delete: (entity: object, options?: object) => Promise<unknown> }} handlers
 */
export function createEntity(record, model, modelName, handlers) {
  const entity = record;
  const snapshot = {};
  for (const fieldName in model.fields) {
    if (fieldName in record) snapshot[fieldName] = toSnapshot(record[fieldName], model.fields[fieldName]);
  }
  Object.defineProperties(entity, {
    [ENTITY_META]: { value: new EntityMeta(snapshot, model, modelName), enumerable: false, writable: true, configurable: false },
    save: { value: (options) => handlers.save(entity, options), enumerable: false },
    delete: { value: (options) => handlers.delete(entity, options), enumerable: false },
  });
  return entity;
}

/**
 * Computes the set of fields whose current value differs from the
 * entity's original (as-loaded) snapshot. Only fields in `model.fields`
 * are considered - relation values attached by eager loading are
 * never part of this, since they aren't persisted columns.
 *
 * @param {Record<string, unknown>} entity
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @returns {Record<string, unknown>}
 */
export function diffEntity(entity, model) {
  const { snapshot } = entity[ENTITY_META];
  const dirty = {};
  for (const fieldName in model.fields) {
    if (!equalsSnapshot(entity[fieldName], snapshot[fieldName], model.fields[fieldName])) {
      dirty[fieldName] = entity[fieldName];
    }
  }
  return dirty;
}

/**
 * Folds a freshly read `record` into an entity that is already tracked (identity-map hit)
 * and returns that entity.
 *
 * The rule the identity map has always had still holds: the in-memory instance wins for any
 * field it already has, because it may carry unsaved edits. What changed with `select` is
 * that the two sides can hold DIFFERENT fields - the entity may have been read partially, or the
 * new read may be - so:
 *
 * - fields the entity doesn't have yet are filled in from the record, in both the live
 *   value and the `original` snapshot, so they start out clean (not dirty);
 * - computed fields the record defines that the entity lacks are defined on it, but only
 *   once everything they depend on is loaded on the entity;
 * - eager-loaded relations are view data, never edited, so they are always refreshed.
 *
 * @param {Record<string, unknown>} entity
 * @param {Record<string, unknown>} record
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @returns {Record<string, unknown>} the same entity
 */
export function mergeRecordIntoEntity(entity, record, model) {
  const { snapshot } = entity[ENTITY_META];
  const original = snapshot;

  for (const [fieldName, field] of Object.entries(model.fields)) {
    if (fieldName in record && !(fieldName in snapshot)) {
      entity[fieldName] = record[fieldName];
      snapshot[fieldName] = toSnapshot(record[fieldName], field);
    }
  }

  const wanted = record[PARTIAL] ? [...record[PARTIAL].computed] : Object.keys(model.computed ?? {});
  const ready = wanted.filter((name) => {
    if (Object.prototype.hasOwnProperty.call(entity, name)) return false;
    for (const dep of expandSelect(model, [name]).fields) if (!(dep in original)) return false;
    return true;
  });
  if (ready.length > 0) defineComputedGetters(entity, model, ready);

  for (const relationName of Object.keys(model.relations ?? {})) {
    if (relationName in record) entity[relationName] = record[relationName];
  }
  return entity;
}
