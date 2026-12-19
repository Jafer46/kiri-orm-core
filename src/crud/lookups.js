import { ValidationError } from "./errors.js";
import { ValueExpression } from "./value.js";
import { UniqueViolationError } from "./database-errors.js";
import { assertPrimaryKeyUntouched } from "./prepare-write.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { objectFilterToDomain, usesOperators } from "../domain/object-filter.js";

/**
 * Shared by the global API, `client.models` and Repository (since 0.4.0): findById, exists,
 * pluck, distinct, findOrCreate, update(id, data) and iterate(). Each surface supplies its own
 * find/create; these helpers hold the rules, so the three can't drift apart.
 */

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

/**
 * `{ [primaryKey]: id }` for findById() / update(id). Refuses what would silently match the wrong
 * row: no primary key, a missing id (`{ id: undefined }` would match every row), or a filter
 * object passed where the id belongs.
 */
export function primaryKeyFilter(model, id, method) {
  const key = primaryKeyOf(model);
  if (key === null) {
    throw new ValidationError(model.name, { _: [`${method}() needs a primary key, and model "${model.name}" has none`] });
  }
  if (id === undefined || id === null) {
    throw new TypeError(`${method}() on "${model.name}" needs an id, got ${id}`);
  }
  if (typeof id === "object" && !(id instanceof Date)) {
    throw new TypeError(`${method}() on "${model.name}" takes the id itself (e.g. ${method}(7)), not a filter object`);
  }
  return { [key]: id };
}

/** The field exists() reads (the primary key, else the first stored field): one small column. */
export function probeField(model) {
  return primaryKeyOf(model) ?? Object.keys(model.fields)[0];
}

/** pluck(): the single field to read, checked so a typo can't come back as an array of undefined. */
export function assertPluckField(model, field, method) {
  if (typeof field !== "string" || field.length === 0) {
    throw new TypeError(`${method}() on "${model.name}" takes a field name as its first argument`);
  }
  const known = field in model.fields || (model.computed && Object.prototype.hasOwnProperty.call(model.computed, field));
  if (!known) {
    throw new ValidationError(model.name, { [field]: [`unknown field "${field}" on model "${model.name}"`] });
  }
}

/**
 * update(id, data) loads the document, assigns `data` and saves it, so hooks, validation and dirty
 * tracking behave exactly like `doc.save()`. Only stored fields can be assigned that way: an
 * unknown key would be dropped without a word, and a relation or a Value.increment() has no
 * meaning on a document - those are refused with the call that does them.
 */
export function assertUpdateData(model, data) {
  if (!isPlainObject(data)) {
    throw new TypeError(`update(id, data) on "${model.name}" needs \`data\`: an object of field values`);
  }
  const keys = Object.keys(data);
  if (keys.length === 0) {
    throw new ValidationError(model.name, { _: ["update() requires at least one field to update"] });
  }
  assertPrimaryKeyUntouched(model, data);
  const errors = {};
  for (const key of keys) {
    if (model.relations && key in model.relations) {
      errors[key] = [`update(id, data) doesn't write relations: use attach() / detach(), or Command values in create()`];
    } else if (!(key in model.fields)) {
      errors[key] = [`unknown field "${key}" on model "${model.name}"`];
    } else if (data[key] instanceof ValueExpression) {
      errors[key] = [`Value.${data[key].kind}() runs in the database: use updateMany({ id }, { ${key}: Value.${data[key].kind}(...) })`];
    }
  }
  if (Object.keys(errors).length > 0) throw new ValidationError(model.name, errors);
}

/**
 * Checks findOrCreate()'s arguments and returns the data to create. `where` must be a plain
 * object of field values that includes a whole unique key (the primary key, a `unique: true`
 * field, or a `constraints.unique` entry) with no null in it: that key is what stops two callers
 * running at the same moment from both creating the row. Without one, nothing in the database
 * can, so it's refused rather than allowed to create duplicates under load.
 */
export function prepareFindOrCreate(model, where, defaults) {
  if (!isPlainObject(where)) {
    throw new TypeError(
      `findOrCreate() on "${model.name}" takes an object of field values to look up (e.g. { email }), not a domain`,
    );
  }
  if (defaults !== undefined && !isPlainObject(defaults)) {
    throw new TypeError(`findOrCreate() on "${model.name}": \`defaults\` must be an object of field values`);
  }
  const errors = {};
  for (const [key, value] of Object.entries(where)) {
    if (!(key in model.fields)) errors[key] = [`unknown field "${key}" on model "${model.name}"`];
    else if (usesOperators(model, key, value)) errors[key] = ["findOrCreate() looks up exact values (it creates the row from them), not operators"];
  }
  for (const key of Object.keys(defaults ?? {})) {
    if (key in where) errors[key] = ["is in both the lookup and `defaults`: put it in one of them"];
  }
  if (Object.keys(errors).length > 0) throw new ValidationError(model.name, errors);

  const given = (field) => where[field] !== undefined && where[field] !== null;
  const pk = primaryKeyOf(model);
  const keys = [
    ...(pk === null ? [] : [[pk]]),
    ...Object.keys(model.fields).filter((f) => model.fields[f].unique).map((f) => [f]),
    ...(model.constraints?.unique ?? []).map((c) => c.fields),
  ];
  if (!keys.some((fields) => fields.every(given))) {
    throw new ValidationError(model.name, {
      _: [
        `findOrCreate() needs the lookup to include a unique key with values (the primary key, a field with ` +
          `\`unique: true\`, or a \`constraints.unique\` entry), so two calls at once can't both create the row. ` +
          `Looked up: ${JSON.stringify(Object.keys(where))}`,
      ],
    });
  }
  return { ...defaults, ...where };
}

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
export async function findOrCreateWith({ db, where, data, find, create }) {
  const existing = await find(where);
  if (existing) return { document: existing, created: false };
  try {
    const document = db.isTransaction ? await db.transaction((savepoint) => create(data, savepoint)) : await create(data);
    return { document, created: true };
  } catch (error) {
    if (!(error instanceof UniqueViolationError)) throw error;
    // Someone else created it - or another unique field clashed, in which case the lookup finds
    // nothing and the error is the honest answer.
    const raced = await find(where);
    if (raced) return { document: raced, created: false };
    throw error;
  }
}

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
export async function* iterateBatches({ model, filter = {}, options = {}, find }) {
  const key = primaryKeyOf(model);
  if (key === null) {
    throw new ValidationError(model.name, { _: [`iterate() pages by primary key, and model "${model.name}" has none`] });
  }
  const { batchSize = 1000, limit, orderBy, offset, ...findOptions } = options;
  if (orderBy !== undefined || offset !== undefined) {
    throw new ValidationError(model.name, {
      [orderBy !== undefined ? "orderBy" : "offset"]: [
        "iterate() reads in primary-key order, batch after batch; sort or skip inside each batch instead",
      ],
    });
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new ValidationError(model.name, { batchSize: ["must be a whole number of at least 1"] });
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new ValidationError(model.name, { limit: ["must be a whole number of at least 0"] });
  }
  if (findOptions.select !== undefined && !findOptions.select.includes(key)) {
    findOptions.select = [...findOptions.select, key]; // each batch starts after the last key read
  }

  let remaining = limit ?? Infinity;
  let last;
  while (remaining > 0) {
    const size = Math.min(batchSize, remaining);
    const page = last === undefined ? filter : after(model, filter, key, last);
    const batch = await find(page, { ...findOptions, orderBy: key, limit: size });
    if (batch.length === 0) return;
    remaining -= batch.length;
    last = batch[batch.length - 1][key];
    yield batch;
    if (batch.length < size) return;
  }
}

/** `filter` AND `key > last`, as a domain; an object filter becomes its equivalent domain. */
function after(model, filter, key, last) {
  const condition = [key, ">", last];
  if (Array.isArray(filter)) return filter.length === 0 ? [condition] : [filter, condition];
  return [...objectFilterToDomain(model, filter), condition];
}
