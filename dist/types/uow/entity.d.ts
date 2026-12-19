/**
 * Symbol-keyed so entity metadata never shows up in Object.keys(),
 * for...in, JSON.stringify(), or spread - the entity looks and
 * behaves exactly like the plain record Repository already returns,
 * with tracking bolted on invisibly rather than requiring a different
 * shape to work with.
 */
export declare const ENTITY_META: unique symbol;
/** @returns {unknown} the snapshot form of `value` */
export declare function toSnapshot(value: any, field: any): unknown;
/**
 * The entity's as-loaded values as a plain object (fresh Dates and json values), e.g. a hook's
 * `ctx.original`. `entity[ENTITY_META].original` returns the same: a copy, so writing to it
 * changes nothing (use markClean()).
 */
export declare function originalValues(entity: any): {};
/** One as-loaded value (e.g. the primary key a save/delete targets). */
export declare function originalValue(entity: any, fieldName: any): any;
/** Whether `fieldName` still holds its as-loaded (last saved) value. */
export declare function isFieldClean(entity: any, fieldName: any): any;
/**
 * Undoes, in memory, a save() whose transaction rolled back (since 0.2.0): each saved field goes
 * back to `before` - its value in the database again - both as the document's value and as its
 * snapshot. A field the caller changed again after that save keeps the newer value, and stays
 * dirty against `before`, so the next save() writes it.
 *
 * @param {Record<string, unknown>} entity
 * @param {Record<string, unknown>} before - field name -> value before the save
 */
export declare function revertSave(entity: Record<string, unknown>, before: Record<string, unknown>): void;
/** Marks a document whose INSERT was rolled back: it has no row, and save() says why. */
export declare function markCreateRolledBack(entity: any): void;
/** Records `value` as the stored value of `fieldName`: the field is clean again. */
export declare function markClean(entity: any, fieldName: any, value: any): void;
export type SnapshotLayout = {
    fields: string[];
    index: Map<string, number>;
    bindings: Map<object, Binding>;
};
export type Binding = {
    layout: SnapshotLayout;
    model: object;
    modelName: string;
    handlers: object;
};
/** The layout of a snapshot holding `names`, in that order: one per model and set of fields. */
export declare function layoutFor(model: any, names: any): any;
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
declare class Document {
    #private;
    /** Attaches snapshot values from a driver row, before createEntity() makes `doc` a document. */
    static attachPending(doc: any, values: any, pending: any): void;
    /** Makes `doc` a tracked document: snapshot `values` (in `binding.layout` order) and its binding. */
    static attach(doc: any, values: any, binding: any): void;
    /** Finishes a document fromRows() created: its row values into snapshot form, and its binding. */
    static bindPending(doc: any, model: any, modelName: any, handlers: any): boolean;
    /** Whether `doc` is a tracked document. */
    static isTracked(doc: any): boolean;
    /** `doc`'s Binding (undefined if it isn't a tracked document). */
    static bindingOf(doc: any): any;
    /** `doc`'s extra state object, created on first use. */
    static extraOf(doc: any): any;
    /** Whether `doc`'s snapshot holds `name`. */
    static holds(doc: any, name: any): any;
    /** `doc`'s snapshot value of `name` (undefined if it holds none). */
    static stored(doc: any, name: any): any;
    /** Sets `doc`'s snapshot value of `name` (already in compact form). */
    static store(doc: any, name: any, value: any): void;
    /** The field names `doc`'s snapshot holds. */
    static names(doc: any): any;
    get save(): (options: any) => any;
    get delete(): (options: any) => any;
    /**
     * JSON.stringify(doc) (since 0.4.0): JSON can't hold a BigInt, so a document of a model with a
     * bigint field writes those values as text ("12345678901234567890"). Any other document is
     * written exactly as before - this returns the document itself.
     */
    toJSON(): {};
    /**
     * Brings a soft-deleted document back (since 0.4.0): clears its deletion time and saves - an
     * ordinary save of its row by id, so update hooks, validation, `updatedAt` and the version check
     * all apply. A document that isn't deleted is returned as it is. (A model with a field named
     * `restore` keeps its field: a document's own fields come before these methods.)
     */
    get restore(): (options: any) => Promise<this>;
    /**
     * Built the first time it's read, then kept in the document's extras, so - as in 0.2.0 - it's the
     * same object on every read and holds anything code adds to it. A document nobody inspects never
     * gets one.
     */
    get [ENTITY_META](): any;
}
/** The prototype of every document (since 0.3.0). See Document. */
export declare const DOCUMENT_PROTOTYPE: Document;
/** A new, empty document object, for fromRow() to fill in: created with the document class from the start. */
export declare function newDocument(): Document;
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
export declare function attachRowSnapshot(record: Record<string, unknown>, values: unknown[], pending: {
    layout: SnapshotLayout;
    jsonText: boolean;
}): void;
/** Test-only: how many documents were given their prototype after creation (the slow path). */
export declare function __documentsGivenPrototypeLate(): number;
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
export declare function createEntity(record: Record<string, unknown>, model: import('../models/define-model.js').ModelDescriptor, modelName: string, handlers: {
    save: (entity: object, options?: object) => Promise<unknown>;
    delete: (entity: object, options?: object) => Promise<unknown>;
}): Record<string, unknown>;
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
export declare function diffEntity(entity: Record<string, unknown>, model: import('../models/define-model.js').ModelDescriptor): Record<string, unknown>;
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
export declare function mergeRecordIntoEntity(entity: Record<string, unknown>, record: Record<string, unknown>, model: import('../models/define-model.js').ModelDescriptor): Record<string, unknown>;
export {};
