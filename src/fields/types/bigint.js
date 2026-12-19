import { CastError } from "../errors.js";
import { DialectValue } from "../storage.js";

/**
 * `bigint` - a 64-bit whole number, exact (since 0.4.0): large ids, counters, amounts in the
 * smallest unit. Its value is a JavaScript BigInt (`12345678901234567890n`), never a number: a
 * number past 2^53 can't hold every whole number, so `integer` stops there.
 *
 * Input: a BigInt; a whole number that is exact (a safe integer); or text of digits ("-42").
 * A number past 2^53 is refused - its digits are already lost before kiri sees it. `min` / `max`
 * take a BigInt, a safe integer or digits.
 *
 * Storage: Postgres `bigint` (the driver returns text: read back as BigInt). SQLite `integer`
 * (64-bit), read with better-sqlite3's safe integers, so every digit comes back - only for queries
 * on models that have a bigint field (see crud/exact-integers.js).
 *
 * In JSON: JSON.stringify can't write a BigInt. A document writes it as text ("12345678901234567890",
 * see Document#toJSON); in values you build yourself, convert it (`String(n)`) before serializing.
 */
const MIN = -(2n ** 63n);
const MAX = 2n ** 63n - 1n;
const DIGITS = /^\s*[+-]?\d+\s*$/;

function toBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && DIGITS.test(value)) return BigInt(value.trim());
  return null;
}

export const bigintType = {
  name: "bigint",

  validateOptions(field) {
    const errors = [];
    for (const bound of ["min", "max"]) {
      if (field[bound] !== undefined && toBigInt(field[bound]) === null) errors.push(`bigint field \`${bound}\` must be a BigInt, a safe integer or digits`);
    }
    if (errors.length === 0 && field.min !== undefined && field.max !== undefined && toBigInt(field.min) > toBigInt(field.max)) {
      errors.push("bigint field `min` cannot be greater than `max`");
    }
    return errors;
  },

  validate(field, value) {
    if (typeof value !== "bigint") return [`expected a BigInt, got ${typeof value === "number" ? `the number ${value}` : JSON.stringify(value)}`];
    if (value < MIN || value > MAX) return [`must fit in 64 bits (${MIN} to ${MAX})`];
    const errors = [];
    if (field.min !== undefined && value < toBigInt(field.min)) errors.push(`must be >= ${toBigInt(field.min)} (got ${value})`);
    if (field.max !== undefined && value > toBigInt(field.max)) errors.push(`must be <= ${toBigInt(field.max)} (got ${value})`);
    return errors;
  },

  cast(field, value) {
    const result = toBigInt(value);
    if (result === null) {
      const why = typeof value === "number" && Number.isInteger(value) ? ` (past 2^53 a number has already lost digits: pass a BigInt, ${Math.trunc(value)}n, or text)` : "";
      throw new CastError(`cannot cast ${typeof value === "number" ? value : JSON.stringify(value)} to bigint${why}`, { fieldType: "bigint", value });
    }
    return result;
  },

  /** Postgres gets the digits as text (exact whatever the driver does with a BigInt); SQLite binds the BigInt. */
  toStorage(field, value) {
    return new DialectValue((dialect) => (dialect === "postgres" ? value.toString() : value));
  },

  fromStorage(field, value) {
    return typeof value === "bigint" ? value : toBigInt(typeof value === "number" ? value : String(value)) ?? value;
  },
};
