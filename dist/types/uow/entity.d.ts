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
export declare function isFieldClean(entity: any, fieldName: any): boolean;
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
