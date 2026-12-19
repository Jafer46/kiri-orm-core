import { attachRelation, attachManyRelation, detachRelation } from "../relations/attach-detach.js";
import { Repository } from "../crud/repository.js";
import { paginateWith } from "../crud/paginate.js";
import { resolveDb } from "../transaction/context.js";
import {
  primaryKeyFilter,
  assertUpdateData,
  prepareFindOrCreate,
  findOrCreateWith,
  iterateBatches,
} from "../crud/lookups.js";

/**
 * The object behind `client.models.<modelName>`. Wraps a shared
 * UnitOfWork (for entity-returning, identity-mapped, dirty-tracked
 * operations) and a Repository (for bulk operations that don't
 * involve a single tracked instance) for one model.
 *
 * Deliberately always returns tracked entities from find/findOne/
 * create - unlike the lower-level Repository (Phase 5, still
 * available directly for advanced use), which returns plain objects.
 * Mixing both return shapes in one app was a concrete source of
 * confusion found while building a multi-file example; the client
 * facade picks one shape and commits to it everywhere.
 */
export class ModelHandle {
  /**
   * @param {import('../uow/unit-of-work.js').UnitOfWork} unitOfWork
   * @param {string} modelName
   */
  constructor(unitOfWork, modelName) {
    this.unitOfWork = unitOfWork;
    this.modelName = modelName;
  }

  get #model() {
    return this.unitOfWork.modelRegistry.getModel(this.modelName);
  }

  get #repo() {
    const db = resolveDb(this.unitOfWork.db, this.unitOfWork.trx);
    return new Repository(db, this.#model, this.unitOfWork.fieldTypeRegistry, this.unitOfWork.modelRegistry);
  }

  /** @param {Record<string, unknown>|unknown[]} [filter] @param {{limit?: number, with?: string[]}} [options] */
  find(filter = {}, options = {}) {
    return this.unitOfWork.find(this.modelName, filter, options);
  }

  /** @param {Record<string, unknown>|unknown[]} [filter] @param {{with?: string[]}} [options] */
  findOne(filter = {}, options = {}) {
    return this.unitOfWork.findOne(this.modelName, filter, options);
  }

  /**
   * The entity with this primary key, or null (since 0.4.0). Takes what findOne() takes.
   * @param {unknown} id
   * @param {{ select?: string[], with?: string[]|object }} [options]
   */
  async findById(id, options = {}) {
    return this.findOne(primaryKeyFilter(this.#model, id, "findById"), options);
  }

  /**
   * Entities from a hand-written query (since 0.4.0): `query(sql\`select * from post where ...\`, { with })`.
   * Cast and tracked like find()'s; the SQL runs as written (no default scope or soft delete added).
   * @param {import('../crud/sql.js').SqlFragment} fragment
   * @param {{ with?: string[]|object }} [options]
   * @returns {Promise<Record<string, unknown>[]>}
   */
  query(fragment, options = {}) {
    return this.unitOfWork.query(this.modelName, fragment, options);
  }

  /** True if any row matches (since 0.4.0): one column of at most one row, nothing tracked. */
  async exists(filter = {}, options = {}) {
    return this.#repo.exists(filter, options);
  }

  /** One field's value from every matching row (since 0.4.0); takes `orderBy`, `limit`, `offset`. */
  async pluck(field, filter = {}, options = {}) {
    return this.#repo.pluck(field, filter, options);
  }

  /** The different values of a field over the matching rows, sorted (since 0.4.0). See Repository.distinct(). */
  async distinct(field, filter = {}, options = {}) {
    return this.#repo.distinct(field, filter, options);
  }

  /**
   * The entity matching `where`, else a new one created from `where` + `defaults`, as
   * `{ document, created }` (since 0.4.0). `where` must include a unique key; see the global
   * Model.findOrCreate().
   *
   * @param {Record<string, unknown>} where
   * @param {Record<string, unknown>} [defaults]
   * @returns {Promise<{ document: Record<string, unknown>, created: boolean }>}
   */
  async findOrCreate(where, defaults = {}) {
    const data = prepareFindOrCreate(this.#model, where, defaults);
    return findOrCreateWith({
      db: resolveDb(this.unitOfWork.db, this.unitOfWork.trx),
      where,
      data,
      find: (w) => this.findOne(w),
      create: (d, savepoint) => this.unitOfWork.create(this.modelName, d, savepoint ? { trx: savepoint } : {}),
    });
  }

  /**
   * Loads the entity with this primary key, sets `data` on it and saves it (since 0.4.0): the same
   * validation, hooks and changed-fields-only UPDATE as `entity.save()`. Returns the entity, or null
   * when no row has that id. Bulk updates by filter: updateMany().
   *
   * @param {unknown} id
   * @param {Record<string, unknown>} data
   */
  async update(id, data) {
    const model = this.#model;
    const filter = primaryKeyFilter(model, id, "update");
    assertUpdateData(model, data);
    const entity = await this.findOne(filter);
    if (entity === null) return null;
    for (const key of Object.keys(data)) entity[key] = data[key];
    await entity.save();
    return entity;
  }

  /**
   * Every matching entity, in batches, in primary-key order (since 0.4.0); see the global
   * Model.iterate(). Options: `batchSize` (default 1000), `limit`, `select`, `with`.
   *
   * Outside `client.transaction()` nothing keeps the entities, so memory stays flat however large
   * the table; inside one, the transaction's identity map holds every entity read until it ends.
   */
  iterate(filter = {}, options = {}) {
    return iterateBatches({ model: this.#model, filter, options, find: (f, o) => this.find(f, o) });
  }

  /**
   * @param {Record<string, unknown>} data - field values, plus optional `hasMany` /
   *   `belongsToMany` relation values as `Command.*()` entries or ids
   */
  create(data) {
    return this.unitOfWork.create(this.modelName, data);
  }

  /**
   * Creates many records at once, returning tracked entities in input
   * order. Cost does not grow with the number of records: one
   * multi-row INSERT per chunk, plus a fixed number of statements per
   * relation written through `Command.*()` values - so this is the
   * right call for imports, and the way to create related records
   * without `attach()`-ing each parent afterwards.
   *
   * All-or-nothing. Every row is validated before anything is
   * written; errors are keyed by row (`[3].title`). Per-row hooks
   * still run. See `createRecords()` for the full contract.
   *
   * @param {Record<string, unknown>[]} dataList
   * @param {{ chunkSize?: number }} [options]
   */
  createMany(dataList, options = {}) {
    return this.unitOfWork.createMany(this.modelName, dataList, options);
  }

  /** Insert, or update the row with the same `conflict` key (since 0.2.0); see the global Model.upsert(). */
  upsert(data, options) {
    return this.unitOfWork.upsert(this.modelName, data, options);
  }

  upsertMany(dataList, options) {
    return this.unitOfWork.upsertMany(this.modelName, dataList, options);
  }

  /**
   * Bulk update, bypassing the identity map and per-row hooks - for
   * "update every row matching this filter" operations where there's
   * no single entity to track. Named distinctly from entity.save()
   * so the different semantics (no hooks, no dirty-tracking) are
   * visible at the call site rather than implicit.
   *
   * @param {Record<string, unknown>|unknown[]} filter
   * @param {Record<string, unknown>} data
   */
  updateMany(filter, data, options = {}) {
    return this.#repo.update(filter, data, options);
  }

  /**
   * Loads relations onto entities you already hold, in one statement per relation - the batched
   * alternative to calling `load()` once per entity (N+1). `spec` is a relation name with its
   * constraints in `options` (`select`, `with`, `where`, `orderBy`, `limit`, `offset`), or a whole
   * `with` value. The entities are changed in place and returned; the related rows are plain records.
   *
   * @param {Record<string, unknown>[]} entities
   * @param {string|string[]|object} spec
   * @param {object} [options]
   */
  loadMany(entities, spec, options = {}) {
    return this.#repo.loadMany(entities, spec, options);
  }

  /** Loads one relation onto one entity (use loadMany() for several - this is one statement per call). */
  load(entity, relationName, options = {}) {
    return this.#repo.load(entity, relationName, options);
  }

  /**
   * One page of entities plus `{ page, perPage, total, pageCount, hasNext, hasPrevious }`.
   * Takes `page`, `perPage`, `total: false`, and anything find() takes. See crud/paginate.js.
   *
   * @param {Record<string, unknown>|unknown[]} [filter]
   * @param {object} [options]
   * @returns {Promise<import('../crud/paginate.js').Page>}
   */
  paginate(filter = {}, options = {}) {
    return paginateWith(
      { modelName: this.modelName, model: this.#model, count: (f, o) => this.count(f, o), find: (f, o) => this.find(f, o) },
      filter,
      options
    );
  }

  /**
   * Groups rows and computes count / sum / avg / min / max in one query. Plain result rows,
   * nothing tracked. See `Repository.aggregate()` for the options.
   *
   * @param {Record<string, unknown>|unknown[]} [filter]
   * @param {object} options - `{ groupBy, aggregates, orderBy, limit, offset }`
   */
  aggregate(filter = {}, options = {}) {
    return this.#repo.aggregate(filter, options);
  }

  /** Number of matching rows. @param {Record<string, unknown>|unknown[]} [filter] */
  count(filter = {}, options = {}) {
    return this.#repo.count(filter, options);
  }

  /** Sum of a numeric field over the matching rows (null if none). */
  sum(field, filter = {}, options = {}) {
    return this.#repo.sum(field, filter, options);
  }

  /** Average of a numeric field over the matching rows (null if none). */
  avg(field, filter = {}, options = {}) {
    return this.#repo.avg(field, filter, options);
  }

  /** Smallest value of a field over the matching rows (null if none). */
  min(field, filter = {}, options = {}) {
    return this.#repo.min(field, filter, options);
  }

  /** Largest value of a field over the matching rows (null if none). */
  max(field, filter = {}, options = {}) {
    return this.#repo.max(field, filter, options);
  }

  /**
   * Bulk delete, same rationale as updateMany() - no hooks run.
   * @param {Record<string, unknown>|unknown[]} filter
   */
  deleteMany(filter, options = {}) {
    return this.#repo.delete(filter, options);
  }

  /**
   * Associates one or more related records via a `belongsToMany`
   * relation's pivot table. Existing associations are left alone
   * (not duplicated) rather than erroring on a repeat attach() of the
   * same pair.
   *
   * @param {Record<string, unknown>|number|string} source - an entity or a raw id
   * @param {string} relationName
   * @param {number|string|Array<number|string>} targetIds
   * @returns {Promise<number>} count of new associations actually inserted
   */
  async attach(source, relationName, targetIds) {
    const db = resolveDb(this.unitOfWork.db, this.unitOfWork.trx);
    return attachRelation(db, this.#model, this.modelName, source, relationName, targetIds);
  }

  /**
   * Bulk version of attach(): associates many sources with their
   * targets at once. Use this instead of calling attach() in a loop -
   * that costs a couple of queries per source, this costs a handful in
   * total. (To attach relations to records you are *creating*, pass
   * them in the create payload instead; see createMany().)
   *
   * @param {string} relationName
   * @param {Array<{ source: Record<string, unknown>|number|string, targets: number|string|Array<number|string> }>} links
   * @returns {Promise<number>} count of new associations actually inserted
   */
  async attachMany(relationName, links) {
    const db = resolveDb(this.unitOfWork.db, this.unitOfWork.trx);
    return attachManyRelation(db, this.#model, this.modelName, relationName, links);
  }

  /**
   * Removes one or more associations via a `belongsToMany` relation's
   * pivot table.
   *
   * @param {Record<string, unknown>|number|string} source
   * @param {string} relationName
   * @param {number|string|Array<number|string>} targetIds
   * @returns {Promise<number>} count of associations removed
   */
  async detach(source, relationName, targetIds) {
    const db = resolveDb(this.unitOfWork.db, this.unitOfWork.trx);
    return detachRelation(db, this.#model, this.modelName, source, relationName, targetIds);
  }
}
