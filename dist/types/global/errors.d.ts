export declare class SaveDeletedError extends Error {
    constructor(message: any);
}
/**
 * A save() or delete() of a document whose row someone else saved since it was read (since 0.4.0,
 * on a model with `version`). Nothing was written: read the row again, apply the change to what it
 * holds now, and save that. `expected` is the version the document was read at, `actual` the one
 * the row has now.
 */
export declare class StaleDocumentError extends Error {
    model: any;
    id: any;
    expected: any;
    actual: any;
    constructor(message: any, { model, id, expected, actual }?: {});
}
