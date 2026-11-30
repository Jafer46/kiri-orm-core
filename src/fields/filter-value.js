import { castValue } from "./cast-value.js";
import { toStorage, DialectValue } from "./storage.js";

/**
 * The value a filter binds for a stored field, given its operator (since 0.2.0). Every filter path
 * uses it - domains, plain-object filters, the direct SQL path and Knex - so they can't disagree.
 *
 * Two types need more than cast-then-store:
 *
 * - `json`: bound as JSON text, exactly as writes store it (`JSON.stringify`). Before, an object
 *   reached SQLite's driver as an object (a TypeError), a string reached Postgres' jsonb as bare
 *   text (invalid JSON), and a string on SQLite never matched its stored JSON text. SQLite compares
 *   the text itself, so an object matches only with its keys in the stored order; Postgres' jsonb
 *   ignores key order.
 * - `decimal`: compared exactly. A value with more decimal places than the field's scale used to be
 *   rounded first (a number) or refused (a string), so `["price", "<", 2.001]` became `< 2.00` and
 *   left out a row at 2.00. See decimalFilterValue().
 *
 * @param {object} field - the field definition
 * @param {string} op - the domain operator ("=" for a plain-object filter)
 * @param {unknown} value - one value (a single item of an `in` list)
 * @param {import('./registry.js').FieldTypeRegistry} fieldTypeRegistry
 */
export function filterValue(field, op, value, fieldTypeRegistry) {
  if (value === null || value === undefined) return value;
  if (field.type === "json") return JSON.stringify(castValue(field, value, fieldTypeRegistry));
  if (field.type === "decimal") {
    const exact = decimalFilterValue(field, op, value);
    if (exact !== undefined) return exact;
  }
  return toStorage(field, castValue(field, value, fieldTypeRegistry), fieldTypeRegistry);
}

const DECIMAL_TEXT = /^\s*([+-]?)(\d*)(?:\.(\d*))?\s*$/;

/** A number, string or bigint as an exact decimal { negative, digits, places }, trailing zeros dropped; null if it isn't one. */
function exactDecimal(value) {
  let negative = false;
  let int = "";
  let frac = "";
  if (typeof value === "bigint") {
    negative = value < 0n;
    int = (negative ? -value : value).toString();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    negative = value < 0;
    // The decimal text JavaScript prints, as the decimal type itself reads numbers (2.001 is "2.001").
    [int, frac = ""] = Math.abs(value).toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 }).split(".");
  } else if (typeof value === "string") {
    const match = DECIMAL_TEXT.exec(value);
    if (!match || (match[2] === "" && (match[3] ?? "") === "")) return null;
    negative = match[1] === "-";
    int = match[2];
    frac = match[3] ?? "";
  } else {
    return null;
  }
  frac = frac.replace(/0+$/, "");
  const digits = BigInt((int || "0") + frac);
  return { negative: negative && digits !== 0n, digits, places: frac.length };
}

/**
 * A decimal filter value with more places than the field's scale, compared exactly; undefined when
 * the value fits the scale (the ordinary cast handles it) or isn't a decimal (the cast reports it).
 *
 * - Postgres: `numeric` compares exactly, so the exact text is bound.
 * - SQLite stores value x 10^scale as an integer, and the bound value can't be one: the comparison is
 *   moved to the nearest integer on the side that keeps it true (`< 200.1` is `< 201`, `<= 200.1` is
 *   `<= 200`, `> 200.1` is `> 200`, `>= 200.1` is `>= 201`). For `=`, `!=` and `in` the scaled
 *   value itself is bound: it isn't a whole number, so it equals no stored value.
 */
function decimalFilterValue(field, op, value) {
  const exact = exactDecimal(value);
  const scale = field.scale ?? 2;
  if (exact === null || exact.places <= scale) return undefined;
  const signed = exact.negative ? -exact.digits : exact.digits;
  const text = `${exact.negative ? "-" : ""}${exact.digits.toString().padStart(exact.places + 1, "0").replace(new RegExp(`(\\d{${exact.places}})$`), ".$1")}`;
  return new DialectValue((dialect) => {
    if (dialect !== "sqlite") return text;
    const factor = 10n ** BigInt(exact.places - scale);
    const floor = signed / factor - (signed % factor < 0n ? 1n : 0n);
    if (op === "<" || op === ">=") return Number(floor + 1n);
    if (op === "<=" || op === ">") return Number(floor);
    return Number(signed) / Number(factor);
  });
}
