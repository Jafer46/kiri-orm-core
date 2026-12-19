import { ValidationError } from "./errors.js";
import { resolveOrder } from "./order.js";
import { scopeOptionsOf } from "./scope.js";
import { primaryKeyOf } from "../models/primary-key.js";
import { objectFilterToDomain } from "../domain/object-filter.js";

/**
 * Page-number pagination: `paginate(filter, { page, perPage, ...findOptions })` returns one page of
 * rows plus what a UI needs to draw the pager.
 *
 * ```js
 * const result = await Post.paginate({ status: "published" }, { page: 2, perPage: 20, orderBy: "-views", with: ["author"] });
 * // { items: [...], page: 2, perPage: 20, total: 137, pageCount: 7, hasNext: true, hasPrevious: true }
 * ```
 *
 * It is `count()` plus `find({ limit, offset })`, so it takes everything find() takes (`orderBy`,
 * `select`, `with`, `trx`, ...) and works the same on the plain Repository, `client.models.*` and
 * `createModel()` models - `items` are whatever that surface's find() returns (entities / documents on
 * the tracked ones).
 *
 * - **Stable pages.** find() adds the primary key as a final tiebreaker whenever an offset is used, so
 *   rows with equal sort values land on exactly one page. Without that, paging by `status` could show a
 *   row twice and skip another.
 * - **Two statements** (count, then the page); one if the page is past the end (nothing to fetch), or
 *   with `total: false`.
 * - **`total: false`** skips the count - which can be the expensive part on a big table - and finds
 *   `hasNext` by asking for one row more than the page. `total` and `pageCount` are then `null`.
 * - The two statements aren't one snapshot: rows added between them can make `total` a little off. Pass a
 *   transaction (`trx`) for a consistent read.
 *
 * Page numbers start at 1. A page past the last is not an error: it is empty, with the real `total`.
 *
 * Cursor (keyset) pagination, since 0.4.0 - pass `after`:
 *
 * ```js
 * const first = await Post.paginate({}, { orderBy: "-createdAt", perPage: 20 });
 * const next = await Post.paginate({}, { orderBy: "-createdAt", perPage: 20, after: first.nextCursor });
 * // { items, perPage, nextCursor, hasNext } - no total and no page numbers
 * ```
 *
 * Every page result carries `nextCursor` (null on the last page). A page after a cursor asks for the
 * rows that sort after the cursor's row - `WHERE (sort keys) > (its values)`, written so an index on
 * the sort column serves it - instead of skipping `offset` rows, so page 50,000 costs what page 2
 * does, and rows inserted or deleted earlier in the order never shift a row onto two pages or off
 * all of them. `after: null` starts from the first page.
 *
 * The cursor is an opaque string holding the last row's sort values and primary key: the next page
 * still works when that row has been deleted meanwhile. It is checked before use: one made for
 * another `orderBy` (or edited) is refused, not read as something else. It is not a secret or a
 * signature - it only says where to continue a query the caller could run anyway.
 *
 * @typedef {{ items: unknown[], page: number, perPage: number, total: number|null, pageCount: number|null,
 *   hasNext: boolean, hasPrevious: boolean, nextCursor: string|null }} Page
 * @typedef {{ items: unknown[], perPage: number, hasNext: boolean, nextCursor: string|null }} CursorPage
 */

export const DEFAULT_PER_PAGE = 20;

/**
 * @param {{ modelName: string, count: (filter: unknown, options: object) => Promise<number>,
 *   find: (filter: unknown, options: object) => Promise<unknown[]> }} source - how to count and to fetch
 * @param {Record<string, unknown>|unknown[]} filter
 * @param {{ page?: number, perPage?: number, total?: boolean }} [options] - the rest goes to find()
 * @returns {Promise<Page>}
 */
export async function paginateWith({ modelName, model, count, find }, filter = {}, options = {}) {
  const fail = (option, message) => {
    throw new ValidationError(modelName, { [option]: [message] });
  };
  if ("after" in options) return cursorPage({ modelName, model, find, fail }, filter, options);
  const { page = 1, perPage = DEFAULT_PER_PAGE, total: wantTotal = true, ...findOptions } = options;
  if (!Number.isInteger(page) || page < 1) fail("page", `\`page\` must be a whole number from 1 (got ${JSON.stringify(page)})`);
  if (!Number.isInteger(perPage) || perPage < 1) fail("perPage", `\`perPage\` must be a whole number of at least 1 (got ${JSON.stringify(perPage)})`);
  for (const key of ["limit", "offset"]) {
    if (key in findOptions) fail(key, `\`${key}\` can't be combined with paginate() - use \`page\` and \`perPage\``);
  }

  const offset = (page - 1) * perPage; // always passed, even 0: that is what makes find() add the primary-key tiebreaker

  // The order find() will use (with its primary-key tiebreaker), for the page's nextCursor.
  const order = model ? resolveOrder(model, { orderBy: findOptions.orderBy, offset }) : null;
  const cursorAfter = (items, hasNext) => (hasNext && order ? cursorFor(order, items[items.length - 1]) : null);

  if (!wantTotal) {
    const rows = await find(filter, { ...findOptions, limit: perPage + 1, offset });
    const items = rows.slice(0, perPage);
    const hasNext = rows.length > perPage;
    return { items, page, perPage, total: null, pageCount: null, hasNext, hasPrevious: page > 1, nextCursor: cursorAfter(items, hasNext) };
  }

  const total = await count(filter, { trx: findOptions.trx, ...scopeOptionsOf(findOptions) });
  const items = total === 0 || offset >= total ? [] : await find(filter, { ...findOptions, limit: perPage, offset });
  const pageCount = Math.ceil(total / perPage);
  const hasNext = page < pageCount;
  return { items, page, perPage, total, pageCount, hasNext, hasPrevious: page > 1, nextCursor: items.length > 0 ? cursorAfter(items, hasNext) : null };
}

/** `after` given: the page of rows sorting after the cursor's row. */
async function cursorPage({ model, find, fail }, filter, options) {
  if (!model) fail("after", "cursor pagination needs the model (this paginate() source doesn't pass one)");
  const { after, perPage = DEFAULT_PER_PAGE, total, page, ...findOptions } = options;
  if (!Number.isInteger(perPage) || perPage < 1) fail("perPage", `\`perPage\` must be a whole number of at least 1 (got ${JSON.stringify(perPage)})`);
  if (page !== undefined) fail("page", "`page` and `after` can't be combined: a cursor page has no number");
  if (total !== undefined && total !== false) fail("total", "a cursor page has no total: count() separately if you need one");
  for (const key of ["limit", "offset"]) {
    if (key in findOptions) fail(key, `\`${key}\` can't be combined with paginate() - use \`perPage\` and \`after\``);
  }
  const key = primaryKeyOf(model);
  if (key === null) fail("after", `cursor pagination needs a primary key, and "${model.name}" has none`);

  // No orderBy: primary-key order. Either way the primary key ends the order (resolveOrder), so
  // every row has exactly one place in it.
  const orderBy = findOptions.orderBy ?? key;
  const order = resolveOrder(model, { orderBy, limit: perPage });
  for (const { field } of order) {
    if (model.fields[field]?.type === "json") fail("orderBy", `cursor pagination can't continue after a JSON value ("${field}")`);
  }
  if (findOptions.select !== undefined) {
    const missing = order.map((o) => o.field).filter((f) => !findOptions.select.includes(f));
    if (missing.length) findOptions.select = [...findOptions.select, ...missing]; // the cursor is made from them
  }

  let pageFilter = filter;
  if (after !== null && after !== undefined) {
    const values = readCursor(after, order, fail);
    const keyset = keysetDomain(model, order, values);
    const base = Array.isArray(filter) ? filter : objectFilterToDomain(model, filter ?? {});
    pageFilter = base.length === 0 ? [keyset] : [base, keyset];
  }
  const rows = await find(pageFilter, { ...findOptions, orderBy, limit: perPage + 1 });
  const items = rows.slice(0, perPage);
  const hasNext = rows.length > perPage;
  return { items, perPage, hasNext, nextCursor: hasNext ? cursorFor(order, items[items.length - 1]) : null };
}

/** "createdAt:desc:,id:asc:" - what a cursor was made for; a cursor is only read back against the same. */
const orderSignature = (order) => order.map(({ field, direction, nulls }) => `${field}:${direction}:${nulls ?? ""}`).join(",");

/** The cursor after `item`: its sort values and the order they belong to, as base64url JSON. */
function cursorFor(order, item) {
  const values = [];
  for (const { field } of order) {
    const value = item?.[field];
    if (value === undefined) return null; // a `select` left a sort field out: no cursor from this page
    values.push(value instanceof Date ? { d: value.toISOString() } : value);
  }
  return Buffer.from(JSON.stringify({ o: orderSignature(order), v: values })).toString("base64url");
}

/** The sort values in a cursor, checked against the order it is used with. */
function readCursor(cursor, order, fail) {
  let parsed;
  try {
    if (typeof cursor !== "string") throw new Error("not a string");
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    fail("after", "`after` isn't a cursor from paginate() (pass a page's nextCursor, or null for the first page)");
  }
  if (!parsed || parsed.o !== orderSignature(order) || !Array.isArray(parsed.v) || parsed.v.length !== order.length) {
    fail("after", "this cursor was made for another orderBy: use cursors with the order they came from");
  }
  return parsed.v.map((value) => (value && typeof value === "object" && typeof value.d === "string" ? new Date(value.d) : value));
}

/**
 * "Sorts after `values`" as a domain, for an order whose last key is unique (the primary key):
 * (k1 after v1) OR (k1 = v1 AND k2 after v2) OR ... A NULL sort value follows the order's NULL
 * placement (see nullsSql()): where NULLs come last, every non-NULL value is before them; where they
 * come first, after them.
 */
function keysetDomain(model, order, values) {
  const pk = primaryKeyOf(model);
  const alternatives = [];
  for (let i = 0; i < order.length; i++) {
    const { field, direction, nulls } = order[i];
    const nullsLast = (nulls ?? (direction === "asc" ? "last" : "first")) === "last";
    const nullable = field !== pk && !model.fields[field]?.required; // else there are no NULLs to place
    const value = values[i];
    let later;
    if (value === null) later = nullsLast ? null : [[field, "!=", null]];
    else {
      const beyond = [field, direction === "asc" ? ">" : "<", value];
      later = nullsLast && nullable ? ["|", [beyond], [[field, "=", null]]] : [beyond];
    }
    if (later !== null) {
      const equal = order.slice(0, i).map((o, j) => [o.field, "=", values[j]]);
      alternatives.push([...equal, later.length === 3 && later[0] === "|" ? later : later[0]]);
    }
  }
  if (alternatives.length === 0) return [[order[order.length - 1].field, "in", []]]; // nothing sorts after it
  // ["|", A, "|", B, C]: A or (B or C), each alternative a nested list of ANDed conditions.
  const anyOf = (list) => (list.length === 1 ? [list[0]] : ["|", list[0], ...anyOf(list.slice(1))]);
  return anyOf(alternatives);
}
