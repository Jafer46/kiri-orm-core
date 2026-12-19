import { defaultFieldTypeRegistry } from "../fields/default-registry.js";
import { Repository } from "../crud/repository.js";
import { createEntity, diffEntity, mergeRecordIntoEntity, ENTITY_META, originalValue } from "./entity.js";
import { HookRegistry } from "./hooks.js";
import { createRecords } from "../crud/create-many.js";
import { upsertRecords } from "../crud/upsert.js";
import { assertPrimaryKeyUntouched } from "../crud/prepare-write.js";
import { withPrimaryKey } from "../crud/select.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { saveEntityLifecycle, deleteEntityLifecycle } from "./lifecycle.js";
import { BY_ID, isScoped } from "../crud/scope.js";
import { resolveDb } from "../transaction/context.js";
import { carryExtras } from "../crud/sql-query.js";
import { writesPlainly } from "../models/managed-fields.js";

/**
 * Ties together identity-mapped loading, dirty-tracked saving, and
 * lifecycle hooks for one logical unit of work - a single request, a
 * single transaction, or any other scope the caller chooses by
 * however long they keep the instance alive. There's no implicit
 * global scope: creating a `new UnitOfWork(...)` per request (or per
 * transaction, via `withUnitOfWork()`) IS what scopes its identity
 * map, deliberately - baking in a framework-specific request
 * lifecycle here would overreach what a core ORM library should own.
 *
 * `find`/`findOne` return tracked entities (see entity.js) rather
 * than the plain objects `Repository` returns directly - loading the
 * same row twice within one `UnitOfWork` returns the exact same
 * object reference both times (the identity map), and each entity
 * gets a `.save()` that only sends the fields that actually changed
 * since it was loaded (dirty tracking, see diffEntity()).
 */
export class UnitOfWork {
  /**
   * @param {import('knex').Knex} db
   * @param {import('../models/registry.js').ModelRegistry} modelRegistry
   * @param {Object} [options]
   * @param {import('../fields/registry.js').FieldTypeRegistry} [options.fieldTypeRegistry]
   * @param {HookRegistry} [options.hooks]
   * @param {import('knex').Knex.Transaction} [options.trx]
   * @param {boolean} [options.identityMap] - keep one object per row across reads (default true).
   *   False: every read returns fresh objects and nothing is retained - for a long-lived unit.
   */
  constructor(db, modelRegistry, options = {}) {
    this.db = db;
    this.modelRegistry = modelRegistry;
    this.fieldTypeRegistry = options.fieldTypeRegistry ?? defaultFieldTypeRegistry;
    this.hooks = options.hooks ?? new HookRegistry();
    this.trx = options.trx;
    this.identityMap = new Map(); // `${modelName}:${pkValue}` -> entity
    this.tracksIdentity = options.identityMap !== false;
  }

  #repositoryFor(modelName) {
    const model = this.modelRegistry.getModel(modelName);
    return {
      model,
      repo: new Repository(this.trx ?? this.db, model, this.fieldTypeRegistry, this.modelRegistry, { documents: true }),
    };
  }

  #identityKey(modelName, pkValue) {
    return `${modelName}:${pkValue}`;
  }

  // One handlers object for every document this unit of work tracks (each EntityMeta points at it).
  #documentHandlers = {
    save: (e, options) => this.saveEntity(e, options),
    delete: (e, options) => this.deleteEntity(e, options),
  };

  /**
   * Wraps a freshly-fetched record as a tracked entity, reusing the
   * existing instance from the identity map if this row (by primary
   * key, the "id" convention used throughout) is already tracked.
   * When reused, the EXISTING in-memory instance wins over the fresh
   * DB read - a second `find()` doesn't clobber unsaved in-progress
   * edits with whatever's currently in the database.
   */
  #trackOrReuse(modelName, model, record) {
    const pk = primaryKeyOf(model);
    const hooks = this.#documentHandlers;
    // Same rule as the global API's withIdentityMap(): only a row with a primary key value has an
    // identity. Before 0.1.7 a model without a primary key keyed every row as "<model>:undefined",
    // so find() returned the first row's object once per row.
    if (!this.tracksIdentity || pk === null || record[pk] === undefined || record[pk] === null) {
      return createEntity(record, model, modelName, hooks);
    }
    const key = this.#identityKey(modelName, record[pk]);
    if (this.identityMap.has(key)) {
      // Field values already on the cached instance win (it may hold unsaved edits); fields it
      // doesn't have yet are filled in, and relations are refreshed. See mergeRecordIntoEntity().
      return mergeRecordIntoEntity(this.identityMap.get(key), record, model);
    }
    const entity = createEntity(record, model, modelName, hooks);
    this.identityMap.set(key, entity);
    return entity;
  }

  /**
   * @param {string} modelName
   * @param {Record<string, unknown>|unknown[]} [filter]
   * @param {{ limit?: number, with?: string[] }} [options]
   * @returns {Promise<Record<string, unknown>[]>}
   */
  async find(modelName, filter = {}, options = {}) {
    const { model, repo } = this.#repositoryFor(modelName);
    // A tracked entity needs its primary key to save, delete and be found in the identity map.
    const records = await repo.find(filter, withPrimaryKey(model, options));
    return records.map((record) => this.#trackOrReuse(modelName, model, record));
  }

  /** Entities from a hand-written `sql` query (since 0.4.0); see Repository.query(). */
  async query(modelName, fragment, options = {}) {
    const { model, repo } = this.#repositoryFor(modelName);
    const records = await repo.query(fragment, options);
    return records.map((record) => carryExtras(record, this.#trackOrReuse(modelName, model, record)));
  }

  /**
   * @param {string} modelName
   * @param {Record<string, unknown>|unknown[]} [filter]
   * @param {{ with?: string[] }} [options]
   * @returns {Promise<Record<string, unknown>|null>}
   */
  async findOne(modelName, filter = {}, options = {}) {
    const results = await this.find(modelName, filter, { ...options, limit: 1 });
    return results[0] ?? null;
  }

  #createRuntime() {
    return {
      db: this.trx ?? this.db,
      modelRegistry: this.modelRegistry,
      fieldTypeRegistry: this.fieldTypeRegistry,
      hooks: this.hooks,
      wrap: (modelName, record) => this.#trackOrReuse(modelName, this.modelRegistry.getModel(modelName), record),
    };
  }

  /**
   * Creates a record and returns it as a tracked entity. Runs
   * `beforeCreate`/`beforeSave` (which may mutate `data` before the
   * insert happens) then `afterCreate`/`afterSave` (with the final
   * entity) around the write.
   *
   * `data` may include `hasMany` / `belongsToMany` relation values as
   * `Command.*()` entries or ids; related records created that way go
   * through their own model's hooks too. See createMany().
   *
   * @param {string} modelName
   * @param {Record<string, unknown>} data
   * @param {{ trx?: import('knex').Knex.Transaction }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  /** Insert or update by `conflict` key, as tracked entities (see crud/upsert.js). Since 0.2.0. */
  async upsert(modelName, data, options = {}) {
    const [entity] = await upsertRecords(this.#createRuntime(), this.modelRegistry.getModel(modelName), [data], { ...options, labels: [""] });
    return entity;
  }

  async upsertMany(modelName, dataList, options = {}) {
    return upsertRecords(this.#createRuntime(), this.modelRegistry.getModel(modelName), dataList, options);
  }

  async create(modelName, data, options = {}) {
    const model = this.modelRegistry.getModel(modelName);
    const [entity] = await createRecords(this.#createRuntime(), model, [data], { ...options, labels: [""] });
    return entity;
  }

  /**
   * Creates many records as tracked entities with a query count that
   * does not grow with the number of records, including any
   * `hasMany` / `belongsToMany` relations named in their payloads.
   * See `createRecords()` (crud/create-many.js) for the mechanics.
   *
   * Per-row hooks still run for every row, in order:
   * `beforeCreate`/`beforeSave` for all rows before anything is
   * written, `afterCreate`/`afterSave` after the whole batch commits
   * (parents first, then any nested children). All-or-nothing.
   *
   * @param {string} modelName
   * @param {Record<string, unknown>[]} dataList
   * @param {{ trx?: import('knex').Knex.Transaction, chunkSize?: number }} [options]
   * @returns {Promise<Record<string, unknown>[]>} entities, in input order
   */
  async createMany(modelName, dataList, options = {}) {
    const model = this.modelRegistry.getModel(modelName);
    return createRecords(this.#createRuntime(), model, dataList, options);
  }

  /**
   * Called by a tracked entity's `.save()`. Computes the dirty fields
   * (see diffEntity()) and, if there are none, issues no SQL at all -
   * an unmodified entity's save() is a true no-op. Otherwise runs
   * `beforeUpdate`/`beforeSave` (which may add to `dirty`), issues an
   * UPDATE containing only the dirty columns, refreshes the entity's
   * original snapshot to the new baseline, then runs
   * `afterUpdate`/`afterSave`.
   *
   * If the save fails - a `before*` hook throws, or the DB write
   * itself fails - the entity's live field values are reverted back
   * to `original` before the error propagates. Without this, a
   * rejected save leaves the entity showing whatever the caller had
   * just assigned (never actually persisted) indefinitely, silently
   * diverging from the database until something else happens to
   * overwrite it - found while testing a transition-guard hook that
   * correctly rejected an update, then noticing the in-memory entity
   * kept reporting the rejected value as if it had taken effect.
   *
   * Hooks receive a third argument, `original`: a snapshot of the
   * entity's field values as they were BEFORE this save (captured
   * before `entity`/`original` are mutated with the new values, so
   * before* and after* hooks both see the same pre-edit snapshot
   * consistently). This matters because `entity` itself holds LIVE
   * values - by the time a `beforeUpdate` hook runs, the caller has
   * already mutated `entity` to the new value, so a hook checking
   * `entity.status === "shipped"` to guard against cancelling an
   * already-shipped order would actually see `"cancelled"` (the new
   * value), not `"shipped"` (what it was) - exactly the bug this
   * `original` parameter exists to prevent, found while writing a
   * transition-guard hook for a multi-module example app.
   *
   * @param {Record<string, unknown>} entity
   * @param {{}} [options]
   */
  async saveEntity(entity, options = {}) {
    const { model, modelName } = entity[ENTITY_META];
    const { repo } = this.#repositoryFor(modelName);
    const pk = primaryKeyOf(model);
    const id = originalValue(entity, pk);
    // Shared with the global API (uow/lifecycle.js). Since 0.2.0 a save that matches no row throws
    // SaveDeletedError here too (UnitOfWork used to report success).
    return saveEntityLifecycle({
      entity,
      model,
      modelName,
      hooks: this.hooks,
      db: resolveDb(this.db, options.trx ?? this.trx),
      // BY_ID only changes anything for a model with scopes or soft delete.
      write: (conn, changes, guard) =>
        repo.update(
          guard === undefined ? { [pk]: id } : { [pk]: id, ...guard },
          changes,
          isScoped(model) ? { ...options, ...BY_ID, trx: conn.isTransaction ? conn : options.trx } : { ...options, trx: conn.isTransaction ? conn : options.trx }
        ),
      // Only a version check or a generated column reads the row back; most models never do.
      read: writesPlainly(model) ? undefined : (conn, field) => repo.pluck(field, { [pk]: id }, { ...BY_ID, trx: conn.isTransaction ? conn : options.trx }),
    });
  }

  /**
   * Called by a tracked entity's `.delete()`: hooks and the DELETE as one unit, then the entity
   * leaves the identity map.
   *
   * @param {Record<string, unknown>} entity
   * @param {{}} [options]
   */
  async deleteEntity(entity, options = {}) {
    const { model, modelName } = entity[ENTITY_META];
    const { repo } = this.#repositoryFor(modelName);
    const pk = primaryKeyOf(model);
    const id = originalValue(entity, pk);
    await deleteEntityLifecycle({
      entity,
      model,
      modelName,
      hooks: this.hooks,
      db: resolveDb(this.db, options.trx ?? this.trx),
      soft: options.soft,
      write: (conn, guard) => repo.delete({ [pk]: id, ...guard }, { ...options, ...BY_ID, soft: false, trx: conn.isTransaction ? conn : options.trx }),
      update: (conn, changes, guard) => repo.update({ [pk]: id, ...guard }, changes, { ...BY_ID, trx: conn.isTransaction ? conn : options.trx }),
      read: (conn, field) => repo.pluck(field, { [pk]: id }, { ...BY_ID, trx: conn.isTransaction ? conn : options.trx }),
    });
    this.identityMap.delete(this.#identityKey(modelName, id));
    return true;
  }
}
