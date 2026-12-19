import { prepareWrite } from "./prepare-write.js";
import { withExactIntegers } from "./exact-integers.js";
import { modelRuleErrors, hasModelRules } from "./rules.js";
import { versionFieldOf, onUpdateFieldsOf, softDeleteFieldOf } from "../models/managed-fields.js";
import { ValidationError } from "./errors.js";
import { toRow, fromRow } from "./row-mapping.js";
import { serializeJsonFields, rowsPerStatement, chunkArray } from "./insert-many.js";
import { advanceSequence, isPostgres } from "./sequence.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { resolveDb, inTransactionIf } from "../transaction/context.js";
import { hookContext, runAfterHooks } from "../uow/lifecycle.js";
import { ENTITY_META, originalValues } from "../uow/entity.js";
import { dialectOfClient } from "../fields/storage.js";
import { translatingErrors } from "./database-errors.js";
import { RelationError } from "../relations/errors.js";

const INSERTED = "__kiri_inserted";

/**
 * Inserts each record, or - when a row with the same `conflict` key exists - updates that row
 * instead, in one `INSERT ... ON CONFLICT` statement per chunk (since 0.2.0). Atomic per row:
 * two requests upserting the same key at once can't both insert, unlike find-then-create.
 *
 *   await User.upsert({ email, name }, { conflict: ["email"] });
 *   await User.upsertMany(rows, { conflict: ["orgId", "email"], update: ["name"] });
 *   await Tag.upsertMany(names.map((name) => ({ name })), { conflict: ["name"], update: false }); // insert if missing
 *
 * Options:
 * - `conflict` (required): the fields that decide whether a row "already exists". They must form a
 *   unique key - the primary key, a `unique: true` field, or a `constraints.unique` entry - because
 *   that's what the database checks.
 * - `update`: the fields to overwrite when the row exists. Default: the fields you passed (never
 *   the conflict fields or the primary key; defaults for fields you left out aren't written over
 *   existing values). An array picks them; `false` means insert-if-missing and leave existing rows alone.
 *
 * Hooks: `beforeSave(record, ctx)` runs first with ctx.event "upsert" and ctx.isNew undefined -
 * whether it will insert isn't known yet. After the write, each row gets `afterCreate` or
 * `afterUpdate` (ctx.event / ctx.isNew say which), then `afterSave` and `afterCommit`, as for
 * create and save. With `update: false`, a row that already existed runs no after-hooks: nothing
 * was written. Postgres reports which rows were inserted; SQLite (one writer at a time) is checked
 * for existing keys inside the same transaction.
 *
 * Returns the stored records (documents, through runtime.wrap) in input order. Relation values
 * aren't accepted here - upsert the related rows separately.
 *
 * @param {import('./create-many.js').CreateRuntime} runtime
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>[]} dataList
 * @param {{ conflict: string[]|string, update?: string[]|false, trx?: import('knex').Knex.Transaction, chunkSize?: number, labels?: string[] }} options
 */
export async function upsertRecords(runtime, model, dataList, options = {}) {
  if (!Array.isArray(dataList)) throw new TypeError(`upsertMany() for model "${model.name}" expects an array of records`);
  if (dataList.length === 0) return [];
  const conflict = resolveConflict(model, options.conflict);
  const pk = primaryKeyOf(model);
  const labels = options.labels ?? dataList.map((_, i) => `[${i}]`);
  const { fieldTypeRegistry, hooks } = runtime;
  const baseDb = resolveDb(runtime.db, options.trx);
  const statements = Math.ceil(dataList.length / rowsPerStatement(baseDb, Object.keys(model.fields).length, options.chunkSize));
  // A model with soft delete runs in a transaction: a row matching a soft-deleted one makes the whole
  // upsert fail, and the rows written before it must go too.
  const softField = softDeleteFieldOf(model);
  const needsTransaction = (hooks?.has(model.name) ?? false) || statements > 1 || softField !== null;

  return translatingErrors(model, () => inTransactionIf(needsTransaction, baseDb, async (db) => {
    const postgres = isPostgres(db);
    const readOptions = { jsonParsed: postgres, dialect: dialectOfClient(db.client), document: Boolean(runtime.wrap) };

    // Phase 1 - beforeSave hooks and validation; nothing is written.
    const rows = [];
    const errors = {};
    for (let i = 0; i < dataList.length; i++) {
      const data = dataList[i];
      if (data === null || typeof data !== "object" || Array.isArray(data)) {
        throw new TypeError(`Cannot upsert model "${model.name}": entry ${labels[i] || "[0]"} must be an object of field values`);
      }
      const relationKey = Object.keys(data).find((key) => key in (model.relations ?? {}));
      if (relationKey) {
        throw new RelationError(`upsert() on "${model.name}" doesn't write relations ("${relationKey}"): upsert or attach the related records separately`);
      }
      if (hooks?.has(model.name, ["beforeSave"])) await hooks.run(model.name, "beforeSave", data, hookContext(db, "upsert", { isNew: undefined, changes: data, model: model.name }));
      const { errors: fieldErrors, values } = prepareWrite(model, data, { partial: false }, fieldTypeRegistry);
      if (Object.keys(fieldErrors).length === 0 && hasModelRules(model)) {
        const ruleErrors = await modelRuleErrors(model, values, hookContext(db, "upsert", { isNew: undefined, changes: values, model: model.name }));
        if (ruleErrors) Object.assign(fieldErrors, ruleErrors); // since 0.4.0
      }
      for (const [field, messages] of Object.entries(fieldErrors)) errors[`${labels[i]}${labels[i] ? "." : ""}${field}`] = messages;
      const provided = Object.keys(data).filter((key) => key in model.fields);
      rows.push({ data, values, provided, key: keyOf(conflict, values) });
    }
    if (Object.keys(errors).length > 0) throw new ValidationError(model.name, errors);

    const seen = new Map();
    for (let i = 0; i < rows.length; i++) {
      if (seen.has(rows[i].key)) {
        throw new ValidationError(model.name, {
          [labels[i] || "conflict"]: [`has the same ${conflict.join(" + ")} as ${labels[seen.get(rows[i].key)] || "another row"}: one statement can't insert or update a row twice`],
        });
      }
      seen.set(rows[i].key, i);
    }

    const updateFields = resolveUpdate(model, options.update, rows, conflict, pk);
    const conflictColumns = conflict.map((f) => model.columns[f]);

    // SQLite can't say which rows a statement inserted; look the keys up first (same transaction).
    const existedBefore = !postgres && hooks?.has(model.name) ? await existingKeys(db, model, conflict, rows, readOptions, fieldTypeRegistry) : null;

    // Phase 2 - the statements.
    await advanceSequence(db, model, rows.map((r) => r.values));
    const stored = new Map(); // key -> { record, inserted }
    for (const chunk of chunkArray(rows, rowsPerStatement(db, Object.keys(model.fields).length, options.chunkSize))) {
      let query = db(model.tableName)
        .insert(chunk.map((r) => toRow(model, serializeJsonFields(model, r.values, fieldTypeRegistry))))
        .onConflict(conflictColumns);
      query = updateFields === null ? query.ignore() : query.merge(mergeSet(db, model, updateFields));
      // Never update a soft-deleted row (since 0.4.0): it comes back below as not written, and is refused.
      if (updateFields !== null && softField !== null) query = query.whereNull(`${model.tableName}.${model.columns[softField]}`);
      const returned = await (postgres ? query.returning(["*", db.raw("(xmax = 0) as ??", [INSERTED])]) : withExactIntegers(query.returning("*"), db, model));
      for (const row of returned) {
        const inserted = postgres ? Boolean(row[INSERTED]) : null;
        const record = fromRow(model, row, fieldTypeRegistry, readOptions);
        const key = keyOf(conflict, record);
        stored.set(key, { record, inserted: inserted ?? (existedBefore ? !existedBefore.has(key) : true) });
      }
    }
    // `update: false` returns nothing for a row that already existed: read those back.
    const missing = rows.filter((r) => !stored.has(r.key));
    if (missing.length > 0) {
      for (const record of await readByKeys(db, model, conflict, missing, readOptions, fieldTypeRegistry)) {
        stored.set(keyOf(conflict, record), { record, inserted: false, untouched: true });
      }
    }
    // A row that matched a soft-deleted one (since 0.4.0): refused, and the transaction undoes the rest.
    if (softField !== null) {
      const refused = {};
      rows.forEach((row, i) => {
        const record = stored.get(row.key)?.record;
        if (record && record[softField] !== null && record[softField] !== undefined) {
          refused[labels[i] || conflict.join("+")] = [
            `matches a soft-deleted "${model.name}" (${conflict.map((f) => `${f} ${JSON.stringify(record[f])}`).join(", ")}): restore() it first, or delete it with { soft: false }`,
          ];
        }
      });
      if (Object.keys(refused).length > 0) throw new ValidationError(model.name, refused);
    }

    // Phase 3 - documents and after-hooks (inside the unit; afterCommit after it).
    const results = [];
    for (const row of rows) {
      const entry = stored.get(row.key);
      const result = runtime.wrap ? runtime.wrap(model.name, entry.record) : entry.record;
      if (hooks && !entry.untouched) {
        const event = entry.inserted ? "create" : "update";
        const written = result?.[ENTITY_META] ? originalValues(result) : { ...entry.record };
        const changes = entry.inserted ? written : Object.fromEntries(updateFields.map((f) => [f, row.values[f]]));
        await runAfterHooks(hooks, model.name, db, event, result, hookContext(db, event, { isNew: entry.inserted, changes, model: model.name }));
      }
      results.push(result);
    }
    return results;
  }));
}

function resolveConflict(model, conflictOption) {
  const conflict = typeof conflictOption === "string" ? [conflictOption] : conflictOption;
  const fail = (message) => {
    throw new ValidationError(model.name, { conflict: [message] });
  };
  if (!Array.isArray(conflict) || conflict.length === 0) {
    fail(`upsert needs \`conflict\`: the fields that identify an existing row, e.g. { conflict: ["email"] }`);
  }
  for (const f of conflict) if (!(f in model.fields)) fail(`"${f}" is not a field of "${model.name}"`);
  const same = (fields) => fields.length === conflict.length && fields.every((f) => conflict.includes(f));
  const pk = primaryKeyOf(model);
  const isUniqueKey =
    (pk !== null && same([pk])) ||
    (conflict.length === 1 && model.fields[conflict[0]].unique) ||
    (model.constraints?.unique ?? []).some((c) => same(c.fields));
  if (!isUniqueKey) {
    fail(
      `${JSON.stringify(conflict)} isn't a unique key of "${model.name}". Use the primary key, a field with \`unique: true\`, ` +
        `or add it to the model's constraints: { unique: [${JSON.stringify(conflict)}] }`
    );
  }
  return conflict;
}

/**
 * The SET of an upsert's update: each field from the new row (`excluded`), plus what kiri manages
 * on every update (since 0.4.0) - `onUpdate` fields (`updatedAt`) take the new row's value, which
 * their default set to now, and the version field adds 1 to the row's own. `createdAt` is not
 * among them: an update keeps when the row was created.
 */
function mergeSet(db, model, updateFields) {
  const set = {};
  for (const f of updateFields) set[model.columns[f]] = db.raw("excluded.??", [model.columns[f]]);
  for (const [f] of onUpdateFieldsOf(model)) {
    if (!(model.columns[f] in set)) set[model.columns[f]] = db.raw("excluded.??", [model.columns[f]]);
  }
  const versionField = versionFieldOf(model);
  if (versionField !== null) set[model.columns[versionField]] = db.raw("??.?? + 1", [model.tableName, model.columns[versionField]]);
  return set;
}

function resolveUpdate(model, updateOption, rows, conflict, pk) {
  if (updateOption === false) return null;
  const excluded = new Set([...conflict, ...(pk ? [pk] : [])]);
  if (Array.isArray(updateOption)) {
    for (const f of updateOption) {
      if (!(f in model.fields)) throw new ValidationError(model.name, { update: [`"${f}" is not a field of "${model.name}"`] });
      if (excluded.has(f)) throw new ValidationError(model.name, { update: [`"${f}" identifies the row (conflict key or primary key) and can't be updated by an upsert`] });
    }
    return updateOption.length > 0 ? [...updateOption] : null;
  }
  if (updateOption !== undefined) throw new ValidationError(model.name, { update: ["`update` must be an array of field names, or false"] });
  // The id of an existing row is never rewritten: the primary key is left out even if passed.
  const provided = new Set();
  for (const row of rows) for (const f of row.provided) if (!excluded.has(f)) provided.add(f);
  return provided.size > 0 ? [...provided] : null; // nothing to change -> behaves like `update: false`
}

const keyOf = (conflict, values) => JSON.stringify(conflict.map((f) => values[f] ?? null));

async function readByKeys(db, model, conflict, rows, readOptions, fieldTypeRegistry) {
  const columns = conflict.map((f) => model.columns[f]);
  const found = [];
  for (const chunk of chunkArray(rows, 1000)) {
    const query =
      columns.length === 1
        ? db(model.tableName).whereIn(columns[0], chunk.map((r) => storageValue(r.values, conflict[0])))
        : db(model.tableName).whereIn(columns, chunk.map((r) => conflict.map((f) => storageValue(r.values, f))));
    for (const row of await withExactIntegers(query, db, model)) found.push(fromRow(model, row, fieldTypeRegistry, readOptions));
  }
  return found;

  function storageValue(values, field) {
    return serializeJsonFields(model, { [field]: values[field] }, fieldTypeRegistry)[field];
  }
}

async function existingKeys(db, model, conflict, rows, readOptions, fieldTypeRegistry) {
  const records = await readByKeys(db, model, conflict, rows, readOptions, fieldTypeRegistry);
  return new Set(records.map((record) => keyOf(conflict, record)));
}
