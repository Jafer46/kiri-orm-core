import { dialectOfClient } from "../fields/storage.js";

/**
 * Exact 64-bit integers on SQLite (since 0.4.0). better-sqlite3 returns an INTEGER as a JavaScript
 * number unless a statement asks for "safe integers" (BigInt) - and a number past 2^53 has already
 * lost digits. So every statement that reads rows of a model with a `bigint` field asks for them;
 * no other statement does, so no other model's values change form. A row read that way carries
 * every integer of the row as a BigInt: the row readers turn those of other types (integer, boolean,
 * a datetime's epoch ms) back into numbers (crud/row-mapping.js, aggregate.js).
 *
 * Should a read path ever miss this, a bigint past 2^53 fails to read (CastError) instead of
 * coming back with different digits: fields/types/bigint.js only accepts exact numbers.
 */
const cache = new WeakMap();

/** True when reads of `model`'s rows need exact integers (it has a bigint field). */
export function needsExactIntegers(model) {
  let needs = cache.get(model);
  if (needs === undefined) {
    needs = Object.values(model.fields).some((field) => field.type === "bigint");
    cache.set(model, needs);
  }
  return needs;
}

/** True when `db` is SQLite and any of `models` needs exact integers. */
export function exactIntegersOn(db, ...models) {
  if (!models.some((model) => model && needsExactIntegers(model))) return false;
  return dialectOfClient(db.client) === "sqlite";
}

/** A Knex query reading `models`' rows, asking for exact integers when it must. */
export function withExactIntegers(query, db, ...models) {
  return exactIntegersOn(db, ...models) ? query.options({ safeIntegers: true }) : query;
}
