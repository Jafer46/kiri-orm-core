/**
 * `validate` rules (since 0.4.0), in the same shape as a field type's own `validate(field, value)`:
 * they return what's wrong, and an empty result means nothing is.
 *
 *   // a field rule: the messages for this value (string[]); [] = valid
 *   email: { type: "char", validate: (v) => (v.includes("@") ? [] : ["must contain @"]) }
 *
 *   // a model rule, across fields: messages per field, the shape ValidationError.fieldErrors has
 *   // ("_" for the record as a whole); {} = valid. May be async.
 *   validate: (record) => (record.end < record.start ? { end: ["must be after start"] } : {})
 *
 * Their messages join the built-in checks' (type, length, enum, required) in one ValidationError,
 * every field at once. A rule that throws has a bug: the error propagates as it is. A rule that
 * returns another shape (true, a string) is refused with a TypeError naming it, so a mistake can't
 * pass every value silently.
 */
/**
 * Runs a field's `validate` on a (cast, non-null) value: the messages it returns. Synchronous, as
 * the built-in field checks are; an async check (a lookup) belongs in the model's `validate`.
 *
 * @returns {string[]}
 */
export declare function fieldRuleMessages(model: any, fieldName: any, field: any, value: any): string[];
/**
 * The messages of the model's rules for the record about to be written (the document for a save,
 * the cast values with defaults for a create or upsert), keyed by field (`label` prefixes them for
 * createMany's "[2].field"), or null when every rule passes. Rules from the model, its mixins and
 * its extensions all run, and their messages are combined.
 *
 * @param {object} model - with `validate`: the folded list of rules
 * @param {Record<string, unknown>} record
 * @param {{ isNew: boolean|undefined, changes: object|null, original: object|null, model: string }} ctx
 * @param {string} [label]
 * @returns {Promise<Record<string, string[]>|null>}
 */
export declare function modelRuleErrors(model: object, record: Record<string, unknown>, ctx: {
    isNew: boolean | undefined;
    changes: object | null;
    original: object | null;
    model: string;
}, label?: string): Promise<Record<string, string[]> | null>;
/** True when the model has rules of its own to run on writes. */
export declare const hasModelRules: (model: any) => boolean;
