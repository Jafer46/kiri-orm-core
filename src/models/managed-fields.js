import { InvalidModelDefinitionError } from "./errors.js";
import { Value } from "../crud/value.js";

/**
 * Fields kiri keeps up to date itself (since 0.4.0), turned on with a model option and added as
 * ordinary fields - so they get columns, migrations, schemas and docs like any other:
 *
 *   timestamps: true                                     createdAt + updatedAt (datetime)
 *   timestamps: { createdAt: "created", updatedAt: false }   other names, or only one of them
 *   version: true                                        an integer `version` for optimistic locking
 *   version: "lockVersion"                               ... under another name
 *   softDelete: true                                     a datetime `deletedAt`: null while the row is live (crud/scope.js)
 *
 * - `createdAt` is set when a row is created (unless the create gives a value - imports keep theirs).
 * - `updatedAt` is set on create and on every write that changes the row: a save with changes,
 *   update(id), updateMany(), an upsert that updates. A save with nothing to write leaves it alone.
 *   It is the field option `onUpdate: () => new Date()` (any field may have an `onUpdate`).
 * - `version` starts at 1. A save checks the row still holds the version that was read and adds 1
 *   in the same UPDATE; if someone else saved first, nothing is written and a StaleDocumentError is
 *   thrown. Bulk writes (updateMany, upsert) add 1 without checking. Only kiri writes it.
 *
 * Times come from the app's clock (`new Date()`), so the saved document holds the exact value
 * without reading it back, the same way on both databases.
 *
 * A field of the same name defined in `fields` keeps its own options on top (a different column
 * name, say); its type must stay what the option needs.
 */
const now = () => new Date();

/** The model definition with the fields its `timestamps` / `version` options add. */
export function expandManagedFields(def) {
  if (def.timestamps === undefined && def.version === undefined && def.softDelete === undefined) return def;
  const label = def.name ?? def.extend ?? "model";
  const added = {};

  if (def.timestamps !== undefined && def.timestamps !== false) {
    const names = timestampNames(label, def.timestamps);
    if (names.createdAt) added[names.createdAt] = { type: "datetime", default: now };
    if (names.updatedAt) added[names.updatedAt] = { type: "datetime", default: now, onUpdate: now };
  }
  if (def.version !== undefined && def.version !== false) {
    if (def.version !== true && (typeof def.version !== "string" || !def.version)) {
      throw new InvalidModelDefinitionError(`Model "${label}": \`version\` must be true or a field name, got ${JSON.stringify(def.version)}`);
    }
    added[def.version === true ? "version" : def.version] = { type: "integer", required: true, default: 1, version: true };
  }
  if (def.softDelete !== undefined && def.softDelete !== false) {
    if (def.softDelete !== true && (typeof def.softDelete !== "string" || !def.softDelete)) {
      throw new InvalidModelDefinitionError(`Model "${label}": \`softDelete\` must be true or a field name, got ${JSON.stringify(def.softDelete)}`);
    }
    // NULL while the row is live; when it was soft-deleted otherwise. See crud/scope.js.
    added[def.softDelete === true ? "deletedAt" : def.softDelete] = { type: "datetime", softDelete: true };
  }

  const fields = { ...(def.fields ?? {}) };
  for (const [name, managed] of Object.entries(added)) {
    const own = fields[name];
    if (own !== undefined && own.type !== undefined && own.type !== managed.type) {
      throw new InvalidModelDefinitionError(
        `Model "${label}": field "${name}" is ${own.type}, but the option that manages it needs a ${managed.type} field`
      );
    }
    fields[name] = own === undefined ? managed : { ...managed, ...own };
  }
  return { ...def, fields };
}

function timestampNames(label, option) {
  if (option === true) return { createdAt: "createdAt", updatedAt: "updatedAt" };
  if (option && typeof option === "object" && !Array.isArray(option)) {
    const names = { createdAt: "createdAt", updatedAt: "updatedAt" };
    for (const key of Object.keys(option)) {
      if (!(key in names)) throw new InvalidModelDefinitionError(`Model "${label}": unknown \`timestamps\` key "${key}" (createdAt, updatedAt)`);
      const value = option[key];
      if (value !== false && (typeof value !== "string" || !value)) {
        throw new InvalidModelDefinitionError(`Model "${label}": \`timestamps.${key}\` must be a field name or false`);
      }
      names[key] = value;
    }
    return names;
  }
  throw new InvalidModelDefinitionError(`Model "${label}": \`timestamps\` must be true, false or { createdAt, updatedAt }`);
}

const versionCache = new WeakMap();
const softDeleteCache = new WeakMap();
const generatedCache = new WeakMap();

/** The model's generated fields (computed by the database), usually none. */
export function generatedFieldsOf(model) {
  let list = generatedCache.get(model);
  if (list === undefined) {
    list = Object.keys(model.fields).filter((f) => model.fields[f].generated !== undefined);
    generatedCache.set(model, list);
  }
  return list;
}

/** The model's soft-delete field name (`deletedAt`), or null. */
export function softDeleteFieldOf(model) {
  let name = softDeleteCache.get(model);
  if (name === undefined) {
    name = Object.keys(model.fields).find((f) => model.fields[f].softDelete === true) ?? null;
    softDeleteCache.set(model, name);
  }
  return name;
}
const onUpdateCache = new WeakMap();

/** The model's version field name, or null. */
export function versionFieldOf(model) {
  let name = versionCache.get(model);
  if (name === undefined) {
    name = Object.keys(model.fields).find((f) => model.fields[f].version === true) ?? null;
    versionCache.set(model, name);
  }
  return name;
}

/** The model's fields with an `onUpdate`, as [name, fn] pairs (cached; usually empty). */
export function onUpdateFieldsOf(model) {
  let list = onUpdateCache.get(model);
  if (list === undefined) {
    list = Object.entries(model.fields).filter(([, f]) => typeof f.onUpdate === "function").map(([name, f]) => [name, f.onUpdate]);
    onUpdateCache.set(model, list);
  }
  return list;
}

const plainWriteCache = new WeakMap();

/**
 * True when an UPDATE of `model`'s rows writes exactly the data it's given: no `onUpdate` field,
 * no version, no generated column to read back (cached). A save of such a model - most models -
 * then takes the same path it took in 0.3.0, without the steps those features need: on SQLite a
 * save takes a few microseconds, so even small per-save costs show.
 */
export function writesPlainly(model) {
  let plain = plainWriteCache.get(model);
  if (plain === undefined) {
    plain = onUpdateFieldsOf(model).length === 0 && versionFieldOf(model) === null && generatedFieldsOf(model).length === 0;
    plainWriteCache.set(model, plain);
  }
  return plain;
}

/** Adds each `onUpdate` field `data` doesn't set: what a write that changes the row also writes. */
export function withOnUpdateValues(model, data) {
  const fields = onUpdateFieldsOf(model);
  if (fields.length === 0) return data;
  let result = data;
  for (const [name, fn] of fields) {
    if (Object.prototype.hasOwnProperty.call(data, name)) continue;
    if (result === data) result = { ...data };
    result[name] = fn();
  }
  return result;
}

/**
 * The one value kiri itself writes into a version field on an update: +1 in the database. Bulk
 * writes add it; Repository.update refuses any other value for the field, so nothing but kiri
 * moves a version (a caller's Value.decrement() would break the check for everyone else).
 */
export const VERSION_BUMP = Value.increment(1);
