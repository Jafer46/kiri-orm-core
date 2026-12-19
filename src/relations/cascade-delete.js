import { RelationError } from "./errors.js";
import { ON_DELETE_ACTIONS } from "./define-relation.js";
import { resolveOnDelete } from "./foreign-keys.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { IN_LIST_CHUNK } from "../crud/chunk.js";
import { chunkArray } from "../crud/insert-many.js";
import { resolveDb } from "../transaction/context.js";

// Since foreign keys became real database constraints (see foreign-keys.js), the database applies
// onDelete itself and a delete is a single statement. Everything in this file is therefore only
// the FALLBACK for the one case a constraint can't cover: a `belongsTo` that opted out with
// `constraint: false`. Models nothing opted-out points at never reach it.

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Every `belongsTo` relation with `constraint: false`, on any model in the registry, that
 * points AT `modelName` - the relationships the database can't protect, so the ORM must.
 *
 * @returns {Array<{ childModel: import('../models/define-model.js').ModelDescriptor, relation: import('./define-relation.js').RelationDescriptor }>}
 */
function findIncomingBelongsTo(modelRegistry, modelName) {
  const found = [];
  const owner = modelRegistry.getModel(modelName);
  for (const name of modelRegistry.listModels()) {
    const childModel = modelRegistry.getModel(name);
    for (const relation of Object.values(childModel.relations ?? {})) {
      if (relation.type === "belongsTo" && relation.constraint === false && relation.model === modelName) {
        found.push({ childModel, relation });
      } else if (relation.type === "belongsTo" && relation.polymorphic && ownsPolymorphic(owner, childModel, relation)) {
        // A polymorphic belongsTo (since 0.4.0): its rows whose type names this model.
        found.push({ childModel, relation, typeValue: modelName });
      }
    }
  }
  return found;
}

/**
 * Whether deleting rows of `owner` concerns a polymorphic belongsTo: the owner declares the other
 * side (a polymorphic hasMany / hasOne to the child, same type field and key), or the belongsTo
 * lists it in `polymorphic.models`. Other models' deletes don't look - so a delete of a model
 * that is no one's owner stays one statement.
 */
function ownsPolymorphic(owner, childModel, relation) {
  if (relation.polymorphic.models?.includes(owner.name)) return true;
  return Object.values(owner.relations ?? {}).some(
    (r) => r.polymorphic && r.type !== "belongsTo" && r.model === childModel.name && r.polymorphic.typeField === relation.polymorphic.typeField && r.foreignKey === relation.foreignKey
  );
}

/** A child query narrowed to one owner model's rows when the relation is polymorphic. */
const ofType = (query, childModel, relation, typeValue) =>
  typeValue === undefined ? query : query.where(childModel.columns[relation.polymorphic.typeField], typeValue);

/**
 * Whether deleting a row of `modelName` needs anything beyond a plain `DELETE ... WHERE ...`
 * - i.e. whether a `constraint: false` relation points at it. Anything else is handled by the
 * database's own foreign keys. Pure registry inspection, no query.
 *
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {string} modelName
 * @returns {boolean}
 */
export function hasIncomingRelations(modelRegistry, modelName) {
  if (!modelRegistry) return false;
  return findIncomingBelongsTo(modelRegistry, modelName).length > 0;
}

/**
 * Deletes the rows of `model` matching `ids`, honoring the `onDelete` setting of every
 * `constraint: false` relation that points at it.
 * Recurses for `"cascade"`, so a multi-level chain (invoice -> line item
 * -> discount) is deleted bottom-up correctly.
 *
 * Every `"restrict"` relation across the WHOLE operation is checked
 * before anything is deleted or nulled, so a refusal never leaves a
 * partial cascade behind - see the transaction wrapping in
 * `deleteRowsWithCascade()` below, which is the actual entry point.
 *
 * @param {import('knex').Knex} db - already a transaction
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Array<number|string>} ids
 * @returns {Promise<number>} rows of `model` actually deleted
 */
async function cascadeDelete(db, modelRegistry, model, ids) {
  if (ids.length === 0) return 0;

  const incoming = findIncomingBelongsTo(modelRegistry, model.name).map(({ childModel, relation, typeValue }) => ({
    childModel,
    relation,
    typeValue,
    action: resolveOnDelete(childModel, relation),
  }));

  // Every restrict check happens before any mutation - a refusal must
  // never leave setNull/cascade partially applied for an earlier relation.
  for (const { childModel, relation, action, typeValue } of incoming) {
    if (action !== "restrict") continue;
    const column = childModel.columns[relation.foreignKey];
    let blocking;
    for (const chunk of chunkArray(ids, IN_LIST_CHUNK)) {
      blocking = await ofType(db(childModel.tableName).whereIn(column, chunk), childModel, relation, typeValue).first(column);
      if (blocking) break;
    }
    if (blocking) {
      throw new RelationError(
        `Can't delete from "${model.name}": "${childModel.name}.${relation.foreignKey}" (belongsTo, onDelete: "restrict") ` +
          `still has at least one row pointing at ${describeIds(ids)}.`
      );
    }
  }

  for (const { childModel, relation, action, typeValue } of incoming) {
    const column = childModel.columns[relation.foreignKey];
    if (action === "setNull") {
      // A polymorphic row loses its type too: it points at nothing, not at some row of that model.
      const cleared = typeValue === undefined ? { [column]: null } : { [column]: null, [childModel.columns[relation.polymorphic.typeField]]: null };
      for (const chunk of chunkArray(ids, IN_LIST_CHUNK)) {
        await ofType(db(childModel.tableName).whereIn(column, chunk), childModel, relation, typeValue).update(cleared);
      }
    } else if (action === "cascade") {
      const childKey = primaryKeyOf(childModel);
      if (childKey === null) {
        throw new RelationError(
          `"${childModel.name}.${relation.foreignKey}" (belongsTo "${relation.model}", onDelete: "cascade") can't cascade: ` +
            `related model "${childModel.name}" has no primary key.`
        );
      }
      const childIdColumn = childModel.columns[childKey];
      const childIds = [];
      for (const chunk of chunkArray(ids, IN_LIST_CHUNK)) {
        const rows = await ofType(db(childModel.tableName).whereIn(column, chunk), childModel, relation, typeValue).select(childIdColumn);
        for (const row of rows) childIds.push(row[childIdColumn]);
      }
      await cascadeDelete(db, modelRegistry, childModel, childIds);
    }
  }

  // Every IN list in this file goes in IN_LIST_CHUNK-sized slices: a cascade through tens of
  // thousands of children went past the databases' bound-parameter limits before 0.1.7.
  let deleted = 0;
  for (const chunk of chunkArray(ids, IN_LIST_CHUNK)) {
    deleted += await db(model.tableName).whereIn(model.columns[primaryKeyOf(model)], chunk).delete();
  }
  return deleted;
}

/** The ids for an error message: all of a few, or a count and a sample of many. */
function describeIds(ids) {
  if (ids.length === 1) return JSON.stringify(ids[0]);
  if (ids.length <= 10) return JSON.stringify(ids);
  return `${ids.length} ids (${JSON.stringify(ids.slice(0, 10)).slice(0, -1)}, ...])`;
}

/**
 * Entry point used by Repository#delete(): resolves `where` to actual
 * ids, then deletes them with full cascade/restrict/setNull handling,
 * in one transaction (joining `options.trx` if given, opening one
 * otherwise) so a `"restrict"` refusal or a mid-cascade failure leaves
 * nothing changed.
 *
 * @param {import('knex').Knex} db
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {(qb: import('knex').Knex.QueryBuilder) => void} where - as built by resolveWhere()
 * @param {{ trx?: import('knex').Knex.Transaction }} [options]
 * @returns {Promise<number>} rows of `model` deleted
 */
export async function deleteRowsWithCascade(db, modelRegistry, model, where, options = {}) {
  const key = primaryKeyOf(model);
  if (key === null) {
    throw new RelationError(
      `Can't apply onDelete handling for "${model.name}": it has no primary key. ` +
        `Remove the relations that point at it, or declare a primary key.`
    );
  }
  const baseDb = resolveDb(db, options.trx);
  const idColumn = model.columns[key];
  const ids = (await baseDb(model.tableName).where(where).select(idColumn)).map((row) => row[idColumn]);
  if (ids.length === 0) return 0;

  if (baseDb.isTransaction) return cascadeDelete(baseDb, modelRegistry, model, ids);
  return baseDb.transaction((trx) => cascadeDelete(trx, modelRegistry, model, ids));
}

export { ON_DELETE_ACTIONS };
