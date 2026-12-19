import { softDeleteFieldOf } from "../models/managed-fields.js";
import { needsExactIntegers } from "../crud/exact-integers.js";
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
 * value is stored as JSON text and a Date as its epoch milliseconds; every other field type is a
 * primitive and is stored as-is (primitives can't be mutated in place). A json value JSON can't
 * serialize (a cycle, a BigInt) is kept by reference and compared with ===.
 *
 * Since 0.3.0 the snapshot of a document read through a driver adapter is taken straight from the
 * row the driver returned (see compactSnapshot()): its values are already in that form - SQLite
 * returns json as JSON text and a datetime as epoch ms - except Postgres' parsed json objects and
 * Dates, which are replaced by their JSON text / epoch ms. So the snapshot never shares
 * an object with the document, and in-place edits (`doc.meta.tags.push(...)`) still show as changes.
 * The JSON text the database returned may be formatted differently from `JSON.stringify` (written
 * by another tool); comparing normalizes it before calling a field changed (see equalsSnapshot()).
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
  // since 0.4.0: an array like json (its JSON text), bytes as a copy - both can be edited in place
  if (field.type === "binary" && Buffer.isBuffer(value)) return Buffer.from(value);
  if (field.type === "json" || field.type === "array") {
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
  if ((field.type === "json" || field.type === "array") && typeof stored === "string") return JSON.parse(stored);
  if (field.type === "binary" && Buffer.isBuffer(stored)) return Buffer.from(stored);
  return stored;
}

function equalsSnapshot(value, stored, field) {
  if (stored instanceof ByReference) return value === stored.value;
  if (value === null || value === undefined || stored === null || stored === undefined) return value === stored;
  if (isDateField(field) && (value instanceof Date || typeof stored === "number")) {
    return (value instanceof Date ? value.getTime() : value) === stored;
  }
  if (field.type === "binary") return Buffer.isBuffer(value) && Buffer.isBuffer(stored) && value.equals(stored);
  if (field.type === "json" || field.type === "array") {
    let text;
    try {
      text = JSON.stringify(value);
    } catch {
      return false;
    }
    if (text === stored) return true;
    // The stored text may be the database's own (any formatting): compare it normalized.
    try {
      return typeof stored === "string" && JSON.stringify(JSON.parse(stored)) === text;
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
  const binding = Document.bindingOf(entity);
  const out = {};
  for (const name of Document.names(entity)) out[name] = fromSnapshot(Document.stored(entity, name), binding.model.fields[name]);
  return out;
}

/** One as-loaded value (e.g. the primary key a save/delete targets). */
export function originalValue(entity, fieldName) {
  return fromSnapshot(Document.stored(entity, fieldName), Document.bindingOf(entity).model.fields[fieldName]);
}

/** Whether `fieldName` still holds its as-loaded (last saved) value. */
export function isFieldClean(entity, fieldName) {
  return equalsSnapshot(entity[fieldName], Document.stored(entity, fieldName), Document.bindingOf(entity).model.fields[fieldName]);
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
  if (entity && Document.isTracked(entity)) Document.extraOf(entity).createRolledBack = true;
}

/** Records `value` as the stored value of `fieldName`: the field is clean again. */
export function markClean(entity, fieldName, value) {
  Document.store(entity, fieldName, toSnapshot(value, Document.bindingOf(entity).model.fields[fieldName]));
}

/**
 * Where a snapshot's values sit (since 0.3.0): `fields` lists the field names it holds, in the
 * order of its values array, and `index` maps a name to its position. One per model and set of
 * fields (layoutFor()), so every document holding the same fields shares it.
 *
 * @typedef {{ fields: string[], index: Map<string, number>, bindings: Map<object, Binding> }} SnapshotLayout
 */

/**
 * What every document of one layout, model and caller shares (since 0.3.0): the layout, the
 * model, and the handlers that save and delete it (the global API's per model, or a UnitOfWork's).
 * A document keeps only its snapshot values and a pointer to this.
 *
 * @typedef {{ layout: SnapshotLayout, model: object, modelName: string, handlers: object }} Binding
 */

const layoutsByModel = new WeakMap(); // model -> Map<field names joined, SnapshotLayout>

/** The layout of a snapshot holding `names`, in that order: one per model and set of fields. */
export function layoutFor(model, names) {
  let layouts = layoutsByModel.get(model);
  if (!layouts) layoutsByModel.set(model, (layouts = new Map()));
  const key = names.join("\u0000");
  let layout = layouts.get(key);
  if (!layout) {
    layout = { fields: names, index: new Map(names.map((name, i) => [name, i])), bindings: new Map() };
    layouts.set(key, layout);
  }
  return layout;
}

/** The binding for `layout`, `model` and `handlers`, shared by all their documents. */
function bindingFor(layout, model, modelName, handlers) {
  let binding = layout.bindings.get(handlers);
  if (!binding || binding.model !== model || binding.modelName !== modelName) {
    binding = { layout, model, modelName, handlers };
    layout.bindings.set(handlers, binding);
  }
  return binding;
}

/**
 * Brings snapshot values read from a driver row into snapshot form, in place: each field's value
 * becomes toSnapshot() of the document's value, except where it already is exactly that - SQLite's
 * JSON text (kept as the database returned it, not stringified again) and epoch-ms datetimes.
 * Postgres' parsed json objects and Dates are replaced, so the snapshot never shares an object
 * with the document.
 */
function compactSnapshot(values, layout, record, model, jsonText) {
  const { fields } = layout;
  for (let k = 0; k < fields.length; k++) {
    const raw = values[k];
    // Most values - strings, numbers, null - reach the document unchanged: toSnapshot() of them is
    // the value itself, already in place. Only for primitives: the same OBJECT on both sides (a
    // Date or json value pg parsed) is exactly what the snapshot must not share.
    if (raw === null || raw === undefined || (raw === record[fields[k]] && typeof raw !== "object")) continue;
    const field = model.fields[fields[k]];
    if ((field.type === "json" || field.type === "array") && jsonText && typeof raw === "string") continue;
    if (typeof raw === "number" && field.type === "datetime") continue;
    values[k] = toSnapshot(record[fields[k]], field);
  }
}

/** Snapshot state of documents that weren't created as Document instances (the slow path, see createEntity()). */
const LATE_STATE = new WeakMap(); // object -> { values, binding, extra }

/**
 * The class of every document (since 0.3.0) - one class for every model, every UnitOfWork and the
 * global API. A document's tracking data lives in private fields: invisible to JSON.stringify,
 * Object.keys, spread, `in` and structuredClone, and stored inside the object itself:
 *
 * - `#values`: its snapshot - the as-loaded values in compact form (see toSnapshot()), in the
 *   order of its layout's `fields`;
 * - `#binding`: what it shares with every document of the same layout, model and caller (see
 *   Binding) - so a document carries no per-document metadata object;
 * - `#extra`: null, or `{ values, createRolledBack, view }`: snapshot values stored later that its
 *   layout doesn't hold (an identity-map merge, a field saved after a partial read), and its
 *   `[ENTITY_META]` object once something has read it.
 *
 * Before 0.3.0 each document got its own non-enumerable `save`, `delete` and `[ENTITY_META]`
 * properties and two closures, set with Object.defineProperties() on every row read, plus a
 * metadata object and a snapshot object. Measured on the benchmark's 7-field model, tracking now
 * costs about 110 bytes per document, against about 420 in 0.2.0.
 *
 * What stays the same: the fields - and computed getters - are the document's own enumerable
 * properties, so JSON.stringify, Object.keys, spread and `in` see exactly what they saw before;
 * `save`, `delete` and `[ENTITY_META]` stay out of all of them; `doc.save` read on its own
 * (`const save = doc.save`) is still a function tied to its document; assigning `doc.save` still
 * throws in strict mode; `doc[ENTITY_META]` is still one object per document, with `model`,
 * `modelName`, `original` and `createRolledBack`, that keeps what code adds to it. `doc.constructor` is `Object`, so lodash's isPlainObject() and most "is
 * this a plain object" checks still say yes. What differs: `Object.getPrototypeOf(doc)` is
 * DOCUMENT_PROTOTYPE, not `Object.prototype`; `Object.hasOwn(doc, "save")` is false; and save() or
 * delete() reached through a Proxy around a document throws a TypeError that says so (0.2.0 saved
 * the object behind the proxy).
 */
class Document {
  #values = null;
  #binding = null; // a Binding once tracked; before that, the PendingRows fromRows() attached
  #extra = null;

  /** Attaches snapshot values from a driver row, before createEntity() makes `doc` a document. */
  static attachPending(doc, values, pending) {
    doc.#values = values;
    doc.#binding = pending;
  }

  /** Makes `doc` a tracked document: snapshot `values` (in `binding.layout` order) and its binding. */
  static attach(doc, values, binding) {
    if (#binding in doc) {
      doc.#values = values;
      doc.#binding = binding;
      doc.#extra = null;
    } else {
      LATE_STATE.set(doc, { values, binding, extra: null });
    }
  }

  /** Finishes a document fromRows() created: its row values into snapshot form, and its binding. */
  static bindPending(doc, model, modelName, handlers) {
    if (!(#binding in doc)) return false;
    const pending = doc.#binding;
    if (pending === null || "handlers" in pending) return false; // not pending
    compactSnapshot(doc.#values, pending.layout, doc, model, pending.jsonText);
    doc.#binding = bindingFor(pending.layout, model, modelName, handlers);
    return true;
  }

  /** Whether `doc` is a tracked document. */
  static isTracked(doc) {
    if (#binding in doc) return doc.#binding !== null && "handlers" in doc.#binding;
    return LATE_STATE.has(doc);
  }

  /** `doc`'s Binding (undefined if it isn't a tracked document). */
  static bindingOf(doc) {
    if (#binding in doc) return doc.#binding !== null && "handlers" in doc.#binding ? doc.#binding : undefined;
    return LATE_STATE.get(doc)?.binding;
  }

  /** `doc`'s extra state object, created on first use. */
  static extraOf(doc) {
    if (#binding in doc) return (doc.#extra ??= { values: null, createRolledBack: false, view: null });
    const state = LATE_STATE.get(doc);
    return (state.extra ??= { values: null, createRolledBack: false, view: null });
  }

  /** Whether `doc`'s snapshot holds `name`. */
  static holds(doc, name) {
    const [values, binding, extra] = Document.#parts(doc);
    return values !== null && (binding.layout.index.has(name) || (extra?.values != null && name in extra.values));
  }

  /** `doc`'s snapshot value of `name` (undefined if it holds none). */
  static stored(doc, name) {
    if (#binding in doc) return storedIn(doc.#values, doc.#binding, doc.#extra, name);
    const state = LATE_STATE.get(doc);
    return storedIn(state.values, state.binding, state.extra, name);
  }

  /** Sets `doc`'s snapshot value of `name` (already in compact form). */
  static store(doc, name, value) {
    const [values, binding] = Document.#parts(doc);
    const slot = binding.layout.index.get(name);
    if (slot !== undefined) values[slot] = value;
    else (Document.extraOf(doc).values ??= {})[name] = value;
  }

  /** The field names `doc`'s snapshot holds. */
  static names(doc) {
    const [, binding, extra] = Document.#parts(doc);
    return extra?.values ? [...binding.layout.fields, ...Object.keys(extra.values)] : binding.layout.fields;
  }

  static #parts(doc) {
    if (#binding in doc) return [doc.#values, doc.#binding, doc.#extra];
    const state = LATE_STATE.get(doc);
    return state ? [state.values, state.binding, state.extra] : [null, null, null];
  }

  get save() {
    const doc = this;
    const { handlers } = requireBinding(doc, "save");
    return function save(options) {
      return handlers.save(doc, options);
    };
  }

  get delete() {
    const doc = this;
    const { handlers } = requireBinding(doc, "delete");
    return function remove(options) {
      return handlers.delete(doc, options);
    };
  }

  /**
   * JSON.stringify(doc) (since 0.4.0): JSON can't hold a BigInt, so a document of a model with a
   * bigint field writes those values as text ("12345678901234567890"). Any other document is
   * written exactly as before - this returns the document itself.
   */
  toJSON() {
    const binding = Document.bindingOf(this);
    if (!binding?.model || !needsExactIntegers(binding.model)) return this;
    const out = {};
    for (const key of Object.keys(this)) {
      const value = this[key];
      out[key] = typeof value === "bigint" ? value.toString() : value;
    }
    return out;
  }

  /**
   * Brings a soft-deleted document back (since 0.4.0): clears its deletion time and saves - an
   * ordinary save of its row by id, so update hooks, validation, `updatedAt` and the version check
   * all apply. A document that isn't deleted is returned as it is. (A model with a field named
   * `restore` keeps its field: a document's own fields come before these methods.)
   */
  get restore() {
    const doc = this;
    const binding = requireBinding(doc, "restore");
    return async function restore(options) {
      const field = softDeleteFieldOf(binding.model);
      if (field === null) throw new TypeError(`restore() on "${binding.modelName ?? binding.model.name}": the model has no soft delete`);
      if (doc[field] === null || doc[field] === undefined) return doc;
      doc[field] = null;
      await doc.save(options);
      return doc;
    };
  }

  /**
   * Built the first time it's read, then kept in the document's extras, so - as in 0.2.0 - it's the
   * same object on every read and holds anything code adds to it. A document nobody inspects never
   * gets one.
   */
  get [ENTITY_META]() {
    if (!Document.isTracked(this)) return undefined;
    const extra = Document.extraOf(this);
    return (extra.view ??= new EntityMetaView(this));
  }
}
Object.defineProperty(Document.prototype, "constructor", { value: Object, writable: true, configurable: true });

function storedIn(values, binding, extra, name) {
  const slot = binding.layout.index.get(name);
  if (slot !== undefined) return values[slot];
  return extra?.values ? extra.values[name] : undefined;
}

/**
 * What `doc[ENTITY_META]` returns: the document's model, model name and handlers, a copy of its
 * as-loaded values (`original`), and its `createRolledBack` flag - the properties 0.2.0's metadata
 * object had. Built when first read and kept from then on; the ORM's own hot paths read the
 * private fields directly.
 */
class EntityMetaView {
  #doc;
  constructor(doc) {
    this.#doc = doc;
  }
  get model() {
    return Document.bindingOf(this.#doc).model;
  }
  get modelName() {
    return Document.bindingOf(this.#doc).modelName;
  }
  get handlers() {
    return Document.bindingOf(this.#doc).handlers;
  }
  get original() {
    return originalValues(this.#doc);
  }
  get createRolledBack() {
    return Document.extraOf(this.#doc).createRolledBack;
  }
  set createRolledBack(value) {
    Document.extraOf(this.#doc).createRolledBack = value;
  }
}

function requireBinding(doc, method) {
  const binding = Document.bindingOf(doc);
  if (!binding) {
    throw new TypeError(
      `${method}() was called on something that isn't a document - a Proxy wrapping one, or an object built on ` +
        `DOCUMENT_PROTOTYPE. Call it on the document itself.`
    );
  }
  return binding;
}

/** The prototype of every document (since 0.3.0). See Document. */
export const DOCUMENT_PROTOTYPE = Document.prototype;

/** A new, empty document object, for fromRow() to fill in: created with the document class from the start. */
export function newDocument() {
  return new Document();
}

/**
 * Attaches a driver row's values to a record fromRows() is building, to become its snapshot when
 * createEntity() makes it a document (since 0.3.0): `values` holds the row's values for
 * `pending.layout.fields`, in that order, still in the driver's form (see compactSnapshot()).
 * `pending` is shared by every row of the query: its layout, and whether json arrives as JSON
 * text (SQLite) or parsed (Postgres).
 *
 * @param {Record<string, unknown>} record - a Document instance (fromRow's `document` option)
 * @param {unknown[]} values
 * @param {{ layout: SnapshotLayout, jsonText: boolean }} pending
 */
export function attachRowSnapshot(record, values, pending) {
  Document.attachPending(record, values, pending);
}

let prototypeAttachedLate = 0;
/** Test-only: how many documents were given their prototype after creation (the slow path). */
export function __documentsGivenPrototypeLate() {
  return prototypeAttachedLate;
}

/**
 * Turns a record into a tracked document: the same enumerable field properties, plus a hidden
 * snapshot of the values as loaded, and save()/delete() that call `handlers.save` /
 * `handlers.delete` (see Document).
 *
 * The record itself becomes the document (since 0.2.0; before, its values were copied onto a new
 * object): every record handed in here is a fresh fromRow() result nothing else holds, and its
 * computed getters already read the record itself. What makes in-place edits visible
 * (`entity.dueDate.setDate(...)`, `entity.meta.tags.push(...)`) is the snapshot: it's taken by
 * value (see toSnapshot), never shares an object with the live record.
 *
 * A record fromRows() read from a driver row already carries that row's values (since 0.3.0); they
 * become the snapshot in place. Records read to become documents are created as Document instances
 * (fromRow()'s `document` option). Any other record still works, but gets the prototype here,
 * after creation - which makes the engine slow on that object - so the ORM's own read paths never
 * do that.
 *
 * Decoupled from any particular coordinator: `handlers` just needs `save(entity, options)` and
 * `delete(entity, options)`. UnitOfWork supplies handlers bound to itself, the global API ones
 * closing over the connection and hook registry; each passes the same object for all its documents.
 *
 * @param {Record<string, unknown>} record - a fresh fromRow() result; becomes the entity
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {string} modelName
 * @param {{ save: (entity: object, options?: object) => Promise<unknown>, delete: (entity: object, options?: object) => Promise<unknown> }} handlers
 */
export function createEntity(record, model, modelName, handlers) {
  const entity = record;
  if (Document.bindPending(entity, model, modelName, handlers)) return entity;
  const names = [];
  for (const fieldName in model.fields) if (fieldName in record) names.push(fieldName);
  const values = names.map((name) => toSnapshot(record[name], model.fields[name]));
  if (Object.getPrototypeOf(entity) !== DOCUMENT_PROTOTYPE) {
    prototypeAttachedLate++;
    Object.setPrototypeOf(entity, DOCUMENT_PROTOTYPE);
  }
  const layout = layoutFor(model, names);
  Document.attach(entity, values, bindingFor(layout, model, modelName, handlers));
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
  const dirty = {};
  for (const fieldName in model.fields) {
    if (!equalsSnapshot(entity[fieldName], Document.stored(entity, fieldName), model.fields[fieldName])) {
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
  for (const [fieldName, field] of Object.entries(model.fields)) {
    if (fieldName in record && !Document.holds(entity, fieldName)) {
      entity[fieldName] = record[fieldName];
      Document.store(entity, fieldName, toSnapshot(record[fieldName], field));
    }
  }

  const wanted = record[PARTIAL] ? [...record[PARTIAL].computed] : Object.keys(model.computed ?? {});
  const ready = wanted.filter((name) => {
    if (Object.prototype.hasOwnProperty.call(entity, name)) return false;
    for (const dep of expandSelect(model, [name]).fields) if (!Document.holds(entity, dep)) return false;
    return true;
  });
  if (ready.length > 0) defineComputedGetters(entity, model, ready);

  for (const relationName of Object.keys(model.relations ?? {})) {
    if (relationName in record) entity[relationName] = record[relationName];
  }
  return entity;
}
