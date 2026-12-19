import { fromRows } from "../crud/row-mapping.js";
import { isPostgres } from "../crud/sequence.js";
import { dialectOfClient } from "../fields/storage.js";
import { IN_LIST_CHUNK } from "../crud/chunk.js";
import { orderColumn, nullsSql, dialectOfQuery } from "../crud/order.js";
import { objectFilterToDomain } from "../domain/object-filter.js";
import { withExactIntegers } from "../crud/exact-integers.js";
import { chunkArray } from "../crud/insert-many.js";
import { planSelect, stripHidden } from "../crud/select.js";
import { RelationError } from "./errors.js";
import { resolveLocalKey } from "./keys.js";
import { normalizeWith, parentKeysNeeded } from "./with-spec.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { compileFastFind, runFast } from "../crud/fast-path.js";

/**
 * Fails clearly when the records being loaded onto don't carry the field a relation is
 * matched by. Happens when a record came from `find({ select })` without its join key and
 * is then passed to `load()`; `find({ with })` adds the keys it needs on its own.
 */
function assertKeysLoaded(records, keys, relationName, model) {
  for (const key of keys) {
    if (records.some((record) => !(key in record))) {
      throw new RelationError(
        `Cannot load relation "${relationName}" on model "${model.name}": "${key}" was not loaded on the record ` +
          `(it was left out of \`select\`). Add "${key}" to the select.`
      );
    }
  }
}

/**
 * Batch-loads one relation for a whole set of already-fetched records
 * and attaches the result onto each record under `relationName`.
 * Exactly one additional query is issued per relation (since 0.2.0 belongsToMany too; before, one
 * against the pivot table, one against the related table) regardless
 * of how many records are in `records` - this is the N+1 prevention
 * the roadmap calls for. See defineRelation() for what `foreignKey`/
 * `localKey` mean for each relation type; the logic below mirrors
 * that direction exactly.
 *
 * `node` is this relation's normalized `with` entry (see with-spec.js). When it carries a
 * `select`, only those columns are read - plus whatever join keys this relation, and the
 * relations nested under it, need to match rows up. Those extra fields are reported back
 * as `hidden` so the caller can remove them once nothing needs them any more.
 *
 * @param {import('knex').Knex} db
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>[]} records
 * @param {string} relationName
 * @param {import('./with-spec.js').WithNode} node
 * @param {import('../fields/registry.js').FieldTypeRegistry} fieldTypeRegistry
 * @returns {Promise<{ relatedModel: object, related: Record<string, unknown>[], hidden: string[] }>}
 *   `related` is every distinct related record loaded (each object once, however many parents share it)
 */
async function loadOneRelation(db, modelRegistry, model, records, relationName, node, fieldTypeRegistry) {
  const relation = model.relations?.[relationName];
  if (!relation) {
    throw new RelationError(`Unknown relation "${relationName}" on model "${model.name}"`);
  }
  const relatedModel = modelRegistry.getModel(relation.model); // throws UnknownModelError if missing
  const localKey = resolveLocalKey(relation, model, relatedModel);
  const nestedKeys = parentKeysNeeded(relatedModel, modelRegistry, node.with);
  const table = relatedModel.tableName;
  const windowed = node.limit !== undefined || node.offset !== undefined;

  const toRecords = (rows, plan) => fromRows(relatedModel, rows, fieldTypeRegistry, { computed: plan.computed, jsonParsed: isPostgres(db), dialect: dialectOfClient(db.client) });

  /** ORDER BY for the related rows: the requested order, then the primary key so ties (and a limit) are deterministic. */
  const orderFor = (prefix) => {
    const entries = [...node.order];
    const key = primaryKeyOf(relatedModel);
    if ((windowed || entries.length > 0) && key !== null && !entries.some((e) => e.field === key)) entries.push({ field: key, direction: "asc" });
    return entries.map((e) => ({ column: `${prefix}${relatedModel.columns[e.field]}`, direction: e.direction, nulls: e.nulls, field: e.field === key ? null : relatedModel.fields[e.field] }));
  };

  /**
   * Reads the related rows for one set of parent values, in ONE statement however many parents there
   * are. Without a limit it is a WHERE ... IN (...) (plus the node's `where` and `orderBy`). With a
   * limit/offset - per PARENT, not overall - each parent's rows are numbered by the window function
   * `row_number() OVER (PARTITION BY <parent key> ORDER BY ...)` and the outer query keeps the wanted
   * numbers. `partition` is the column that says which parent a row belongs to.
   */
  const read = async (matchColumn, values, ownKey) => {
    const plan = planSelect(relatedModel, node.select, [ownKey, ...nestedKeys]);
    const related = await inChunks(values, (chunk) => readChunk(matchColumn, chunk, plan, ownKey));
    return { hidden: plan.hidden, related };
  };
  /** The related records for one chunk of parent values (records, not rows: a direct read's rows are arrays). */
  const readChunk = async (matchColumn, values, plan, ownKey) => toRecords(await readChunkRows(matchColumn, values, plan, ownKey), plan);
  const readChunkRows = async (matchColumn, values, plan, ownKey) => {
    if (!windowed || values.length === 1) {
      // The plain read (no per-parent window) is a find() on the related model: written directly
      // when it can be (crud/fast-path.js), like any find.
      const order = orderFor("").map((o) => [relatedModelField(o.column), o.direction, o.nulls]);
      const filter = [[ownKey, "in", values], ...(node.where === undefined ? [] : [asDomain(relatedModel, node.where, modelRegistry)])];
      const paging = windowed ? { limit: node.limit, offset: node.offset } : {};
      const fast = compileFastFind(db, relatedModel, filter, plan.columns, { orderBy: order, ...paging }, fieldTypeRegistry);
      const rows = fast ? await runFast(db, fast) : undefined;
      if (rows !== undefined) return rows;
    }
    let query = withExactIntegers(db(table).whereIn(matchColumn, values), db, relatedModel);
    if (node.whereFn) query = query.where(node.whereFn);

    let rows;
    if (windowed && values.length > 1) {
      const order = orderFor("");
      const orderBy = order.map((o) => `?? ${o.direction === "desc" ? "DESC" : "ASC"}${nullsSql(dialectOfQuery(db), o.field, o.direction, o.nulls)}`).join(", ");
      const inner = query
        .select(plan.columns ?? `${table}.*`)
        .select(db.raw(`row_number() OVER (PARTITION BY ?? ORDER BY ${orderBy}) AS ??`, [matchColumn, ...order.map((o) => o.column), RANK]));
      rows = await rankWindow(db, inner, plan.columns, node);
    } else {
      if (plan.columns) query = query.select(plan.columns);
      for (const { column, direction, nulls, field } of orderFor("")) query = orderColumn(query, column, direction, field, nulls);
      // One parent: a limit per parent is just a LIMIT, no window function needed (since 0.2.0).
      if (windowed) {
        if (node.limit !== undefined) query = query.limit(node.limit);
        if (node.offset) query = query.offset(node.offset);
      }
      rows = await query;
    }
    return rows;
  };
  const fieldOfColumn = new Map(Object.entries(relatedModel.columns).map(([field, column]) => [column, field]));
  const relatedModelField = (column) => fieldOfColumn.get(column);
  const nothing = { relatedModel, related: [], hidden: [] };

  if (relation.type === "belongsTo") {
    assertKeysLoaded(records, [relation.foreignKey], relationName, model);
    const fkValues = uniqueDefined(records.map((r) => r[relation.foreignKey]));

    if (fkValues.length === 0) {
      for (const r of records) r[relationName] = null;
      return nothing;
    }
    const { related, hidden } = await read(relatedModel.columns[localKey], fkValues, localKey);
    const byLocalKey = new Map(related.map((rec) => [rec[localKey], rec]));

    for (const r of records) {
      r[relationName] = byLocalKey.get(r[relation.foreignKey]) ?? null;
    }
    return { relatedModel, related, hidden };
  }

  if (relation.type === "hasOne" || relation.type === "hasMany") {
    assertKeysLoaded(records, [localKey], relationName, model);
    const localValues = uniqueDefined(records.map((r) => r[localKey]));

    if (localValues.length === 0) {
      for (const r of records) r[relationName] = relation.type === "hasMany" ? [] : null;
      return nothing;
    }
    const { related, hidden } = await read(relatedModel.columns[relation.foreignKey], localValues, relation.foreignKey);

    const grouped = new Map();
    for (const rec of related) {
      const key = rec[relation.foreignKey];
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(rec);
    }
    for (const r of records) {
      const group = grouped.get(r[localKey]) ?? [];
      r[relationName] = relation.type === "hasMany" ? group : group[0] ?? null;
    }
    return { relatedModel, related, hidden };
  }

  if (relation.type === "belongsToMany") {
    assertKeysLoaded(records, [localKey], relationName, model);
    const localValues = uniqueDefined(records.map((r) => r[localKey]));
    if (localValues.length === 0) {
      for (const r of records) r[relationName] = [];
      return nothing;
    }
    // The related side of a pivot join is matched against that model's primary key.
    const relatedKey = primaryKeyOf(relatedModel);
    if (relatedKey === null) {
      throw new RelationError(
        `Cannot load belongsToMany "${relationName}" on model "${model.name}": related model "${relatedModel.name}" has no primary key to match the pivot's "${relation.otherKey}" against.`
      );
    }

    // One joined statement: the pivot and the related rows together (since 0.2.0 also when there's
    // no order or limit; before, that case read the pivot, then the related rows - two round trips).
    {
      const plan = planSelect(relatedModel, node.select, [relatedKey, ...nestedKeys]);
      // A `where` on the related rows needs them as a subquery; otherwise join the table itself.
      const related = node.whereFn ? db(table).where(node.whereFn).as("t") : `${table} as t`;
      const order = orderFor("t.");

      const rows = await inChunks(localValues, async (chunk) => {
        let query = withExactIntegers(db({ pv: relation.through }), db, relatedModel)
          .join(related, `t.${relatedModel.columns[relatedKey]}`, `pv.${relation.otherKey}`)
          .whereIn(`pv.${relation.foreignKey}`, chunk)
          .select(db.raw("?? AS ??", [`pv.${relation.foreignKey}`, PARENT]))
          .select(plan.columns ? plan.columns.map((c) => `t.${c}`) : "t.*");

        if (windowed && chunk.length > 1) {
          const orderBy = order.map((o) => `?? ${o.direction === "desc" ? "DESC" : "ASC"}${nullsSql(dialectOfQuery(db), o.field, o.direction, o.nulls)}`).join(", ");
          query = query.select(db.raw(`row_number() OVER (PARTITION BY ?? ORDER BY ${orderBy}) AS ??`, [`pv.${relation.foreignKey}`, ...order.map((o) => o.column), RANK]));
          return rankWindow(db, query, plan.columns ? [...plan.columns.map((c) => c), PARENT] : null, node, PARENT);
        }
        for (const { column, direction, nulls, field } of order) query = orderColumn(query, column, direction, field, nulls);
        if (windowed) {
          // One parent: the per-parent limit is a plain LIMIT.
          if (node.limit !== undefined) query = query.limit(node.limit);
          if (node.offset) query = query.offset(node.offset);
        }
        return query;
      });

      // The same related row may sit under several parents: one object, shared between them.
      const byKey = new Map();
      const byParent = new Map();
      for (const row of rows) {
        const [record] = toRecords([row], plan);
        const key = record[relatedKey];
        if (!byKey.has(key)) byKey.set(key, record);
        if (!byParent.has(row[PARENT])) byParent.set(row[PARENT], []);
        byParent.get(row[PARENT]).push(byKey.get(key));
      }
      for (const r of records) r[relationName] = byParent.get(r[localKey]) ?? [];
      return { relatedModel, related: [...byKey.values()], hidden: plan.hidden };
    }

  }

  return nothing;
}

const RANK = "__rank";
const PARENT = "__parent";

/**
 * Wraps a query that selects a `__rank` column (a per-parent row number) and keeps only the wanted
 * ranks: `offset < rank <= offset + limit`. The outer query orders by rank, so each parent's rows
 * come back in the requested order. `columns` are the columns to carry out (null = all of them).
 */
async function rankWindow(db, inner, columns, node, extraColumn = null) {
  const offset = node.offset ?? 0;
  let outer = db.select(columns ? [...columns, ...(extraColumn && !columns.includes(extraColumn) ? [extraColumn] : [])] : "*").from(inner.as("ranked"));
  outer = outer.where(RANK, ">", offset);
  if (node.limit !== undefined) outer = outer.where(RANK, "<=", offset + node.limit);
  return outer.orderBy(RANK);
}

/** A `where` of a `with` entry as a domain (an object filter as its domain, operators included). */
function asDomain(model, where, modelRegistry) {
  return Array.isArray(where) ? where : objectFilterToDomain(model, where, modelRegistry);
}

function uniqueDefined(values) {
  return [...new Set(values.filter((v) => v !== null && v !== undefined))];
}

async function loadTree(db, modelRegistry, model, records, tree, fieldTypeRegistry) {
  if (records.length === 0) return records;

  for (const [relationName, node] of tree) {
    const relation = model.relations?.[relationName];
    if (relation?.polymorphic && relation.type === "belongsTo") {
      await loadPolymorphicTarget(db, modelRegistry, model, records, relationName, relation, node, fieldTypeRegistry);
      continue;
    }
    const { relatedModel, related, hidden } = await loadOneRelation(
      db, modelRegistry, model, records, relationName, node, fieldTypeRegistry
    );

    // `related` holds each distinct object once, so records shared between parents (every belongsTo
    // lookup for the same key returns the same instance) are never re-queried for the nested level.
    if (node.with.size > 0 && related.length > 0) {
      await loadTree(db, modelRegistry, relatedModel, related, node.with, fieldTypeRegistry);
    }
    // Join keys were only needed to match rows up (here and for the levels below); now they can go.
    stripHidden(related, hidden);
  }
  return records;
}

/**
 * A polymorphic belongsTo (since 0.4.0): each record's `typeField` names the model its
 * `foreignKey` points into. The records are grouped by that model and each group is loaded as an
 * ordinary belongsTo to it - one query per model present, however many records - with that
 * model's own default scope / soft delete (a deleted target reads as null, as any belongsTo).
 * A type naming no registered model is an error, not a silent null: the row points nowhere kiri knows.
 */
async function loadPolymorphicTarget(db, modelRegistry, model, records, relationName, relation, node, fieldTypeRegistry) {
  const { typeField } = relation.polymorphic;
  assertKeysLoaded(records, [relation.foreignKey, typeField], relationName, model);
  const groups = new Map();
  for (const record of records) {
    record[relationName] = null;
    const type = record[typeField];
    if (type === null || type === undefined || record[relation.foreignKey] === null || record[relation.foreignKey] === undefined) continue;
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(record);
  }
  const known = new Set(modelRegistry.listModels());
  for (const [type, group] of groups) {
    if (!known.has(type)) {
      throw new RelationError(
        `Cannot load "${relationName}" on "${model.name}": ${typeField} = ${JSON.stringify(type)}, which is not a registered model`
      );
    }
    // The same load as `belongsTo: { model: type }` - through a view of the model with that relation.
    const asBelongsTo = { ...relation, model: type, polymorphic: undefined };
    const view = { ...model, relations: { ...model.relations, [relationName]: asBelongsTo } };
    const tree = normalizeWith(view, modelRegistry, { [relationName]: { ...node.scope } }, fieldTypeRegistry);
    const { hidden, related } = await loadOneRelation(db, modelRegistry, view, group, relationName, tree.get(relationName), fieldTypeRegistry);
    stripHidden(related, hidden);
  }
}

/**
 * Loads every relation named in `withSpec` for `records`, mutating each record in place and
 * returning the same array. A no-op for an empty `records` array (no queries issued at all).
 *
 * `withSpec` is anything `find({ with })` accepts (see with-spec.js): relation names,
 * dotted paths, and/or `{ relation: { select, with } }` objects. It is validated up front,
 * before any query runs.
 *
 * Supports dot-path nesting - `"items.product"` loads `items` on
 * `model` first (one batched query), then recurses onto every loaded
 * item to load `product` on THEM (another batched query, deduplicated
 * by object reference first so records that share the same related
 * row - e.g. many order items pointing at the same product - aren't
 * redundantly re-queried). Arbitrary depth works the same way,
 * recursively: `"items.product.tags"` loads three levels, each still
 * one query per level regardless of how many records are at that
 * level - the N+1 guarantee holds at every depth, not just the first.
 * Field selection changes which columns each of those queries reads, never how many run.
 *
 * @param {import('knex').Knex} db
 * @param {import('../models/registry.js').ModelRegistry} modelRegistry
 * @param {import('../models/define-model.js').ModelDescriptor} model
 * @param {Record<string, unknown>[]} records
 * @param {unknown} withSpec - relation names / paths / `{ relation: { select, with } }`
 * @param {import('../fields/registry.js').FieldTypeRegistry} fieldTypeRegistry
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function eagerLoad(db, modelRegistry, model, records, withSpec, fieldTypeRegistry) {
  const tree = withSpec instanceof Map ? withSpec : normalizeWith(model, modelRegistry, withSpec, fieldTypeRegistry);
  return loadTree(db, modelRegistry, model, records, tree, fieldTypeRegistry);
}

/**
 * Runs `query(chunk)` for each IN_LIST_CHUNK-sized slice of `values` and concatenates the rows.
 * Each slice is a set of whole parents (or whole related keys), so per-parent grouping, ordering
 * and limits are unchanged; only rows of different parents may come from different statements.
 * One slice - the usual case - is exactly the single statement this always ran.
 */
async function inChunks(values, query) {
  if (values.length <= IN_LIST_CHUNK) return query(values);
  const rows = [];
  for (const chunk of chunkArray(values, IN_LIST_CHUNK)) rows.push(...(await query(chunk)));
  return rows;
}
