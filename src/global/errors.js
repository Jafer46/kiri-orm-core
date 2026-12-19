export class SaveDeletedError extends Error {
  constructor(message) {
    super(message);
    this.name = "SaveDeletedError";
  }
}

/**
 * A save() or delete() of a document whose row someone else saved since it was read (since 0.4.0,
 * on a model with `version`). Nothing was written: read the row again, apply the change to what it
 * holds now, and save that. `expected` is the version the document was read at, `actual` the one
 * the row has now.
 */
export class StaleDocumentError extends Error {
  constructor(message, { model, id, expected, actual } = {}) {
    super(message);
    this.name = "StaleDocumentError";
    this.model = model;
    this.id = id;
    this.expected = expected;
    this.actual = actual;
  }
}
