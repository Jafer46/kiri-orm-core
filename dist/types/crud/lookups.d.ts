/**
 * `{ [primaryKey]: id }` for findById() / update(id). Refuses what would silently match the wrong
 * row: no primary key, a missing id (`{ id: undefined }` would match every row), or a filter
 * object passed where the id belongs.
 */
export declare function primaryKeyFilter(model: any, id: any, method: any): {
    [x: string]: any;
};
/** The field exists() reads (the primary key, else the first stored field): one small column. */
export declare function probeField(model: any): string;
/** pluck(): the single field to read, checked so a typo can't come back as an array of undefined. */
export declare function assertPluckField(model: any, field: any, method: any): void;
/**
 * update(id, data) loads the document, assigns `data` and saves it, so hooks, validation and dirty
 * tracking behave exactly like `doc.save()`. Only stored fields can be assigned that way: an
 * unknown key would be dropped without a word, and a relation or a Value.increment() has no
 * meaning on a document - those are refused with the call that does them.
 */
export declare function assertUpdateData(model: any, data: any): void;
/**
 * Checks findOrCreate()'s arguments and returns the data to create. `where` must be a plain
 * object of field values that includes a whole unique key (the primary key, a `unique: true`
 * field, or a `constraints.unique` entry) with no null in it: that key is what stops two callers
 * running at the same moment from both creating the row. Without one, nothing in the database
 * can, so it's refused rather than allowed to create duplicates under load.
 */
export declare function prepareFindOrCreate(model: any, where: any, defaults: any): any;
/**
 * Find, else create - safe under concurrency. Another caller can create the same row between our
 * read and our insert; the unique key then rejects our insert, and the row they created is read
 * and returned instead. Inside a transaction the insert runs in a savepoint, because on Postgres a
 * failed statement would otherwise abort the caller's whole transaction.
 *
 * @param {{ db: import('knex').Knex, where: object, data: object,
 *   find: (where: object, trx?: object) => Promise<object|null>,
 *   create: (data: object, trx?: object) => Promise<object> }} args
 * @returns {Promise<{ document: object, created: boolean }>}
 */
export declare function findOrCreateWith({ db, where, data, find, create }: {
    db: import('knex').Knex;
    where: object;
    data: object;
    find: (where: object, trx?: object) => Promise<object | null>;
    create: (data: object, trx?: object) => Promise<object>;
}): Promise<{
    document: object;
    created: boolean;
}>;
/**
 * Reads every matching row in batches, in primary-key order, each batch one query that starts
 * after the last key of the one before (`id > last`) - so batch 1,000 costs what batch 1 does
 * (no OFFSET to skip through), and rows inserted or deleted meanwhile never shift a row into two
 * batches or out of all of them.
 *
 * Options: `batchSize` (default 1000), `limit` (rows in total), and `select` / `with` / `trx` as
 * find() takes them. `orderBy` and `offset` are refused: the order is the primary key's.
 *
 * @param {{ model: object, filter: object|unknown[], options: object,
 *   find: (filter: object|unknown[], options: object) => Promise<object[]> }} args
 */
export declare function iterateBatches({ model, filter, options, find }: {
    model: object;
    filter: object | unknown[];
    options: object;
    find: (filter: object | unknown[], options: object) => Promise<object[]>;
}): AsyncGenerator<object[], void, unknown>;
