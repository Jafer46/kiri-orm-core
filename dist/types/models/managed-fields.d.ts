/** The model definition with the fields its `timestamps` / `version` options add. */
export declare function expandManagedFields(def: any): any;
/** The model's generated fields (computed by the database), usually none. */
export declare function generatedFieldsOf(model: any): any;
/** The model's soft-delete field name (`deletedAt`), or null. */
export declare function softDeleteFieldOf(model: any): any;
/** The model's version field name, or null. */
export declare function versionFieldOf(model: any): any;
/** The model's fields with an `onUpdate`, as [name, fn] pairs (cached; usually empty). */
export declare function onUpdateFieldsOf(model: any): any;
/** Adds each `onUpdate` field `data` doesn't set: what a write that changes the row also writes. */
export declare function withOnUpdateValues(model: any, data: any): any;
/**
 * The one value kiri itself writes into a version field on an update: +1 in the database. Bulk
 * writes add it; Repository.update refuses any other value for the field, so nothing but kiri
 * moves a version (a caller's Value.decrement() would break the check for everyone else).
 */
export declare const VERSION_BUMP: import("../crud/value.js").ValueExpression;
