import { CastError } from "../errors.js";
import { DialectValue } from "../storage.js";

/**
 * `decimal` - an exact base-10 number, for money, prices, rates and quantities (since 0.2.0).
 *
 *   price: { type: "decimal", precision: 12, scale: 2 }   // up to 9,999,999,999.99
 *
 * Its value is always a string in canonical form - "1234.50", "-0.05", "0.00" - exactly `scale`
 * decimal places, never a JavaScript number, so nothing is ever rounded behind your back. Do
 * arithmetic with a decimal library (decimal.js, big.js) or in SQL (atomic updates, sums).
 *
 * Input:
 * - a string is exact: "12.5" becomes "12.50"; more decimal places than `scale` is an error;
 * - a JavaScript number is approximate already (0.1 + 0.2 is 0.30000000000000004), so it is
 *   rounded to `scale` places, half away from zero;
 * - a bigint is a whole number.
 *
 * Storage:
 * - Postgres: `numeric(precision, scale)` - exact, and the driver returns it as text.
 * - SQLite has no exact decimal type (a DECIMAL column silently stores floating point), so the
 *   value is stored as an integer scaled by 10^scale: "1234.50" with scale 2 is stored as 123450.
 *   Exact, sorts and compares correctly, and SUM() stays exact. The ORM converts on the way in
 *   (every write and every filter value, through DialectValue) and on the way out.
 *
 * Limits: `precision` (total significant digits) 1-15 and `scale` 0-precision. Fifteen digits is
 * what a SQLite integer read back by the driver keeps exactly (JavaScript numbers are exact up to
 * 2^53); with scale 2 that is 9,999,999,999,999.99. Defaults: precision 15, scale 2.
 */
export const MAX_DECIMAL_PRECISION = 15;

const shape = (field) => ({ precision: field.precision ?? MAX_DECIMAL_PRECISION, scale: field.scale ?? 2 });

const DECIMAL_TEXT = /^\s*([+-]?)(\d*)(?:\.(\d*))?\s*$/;

/** Canonical text with exactly `scale` places from sign, integer digits and fraction digits. */
function canonical(sign, int, frac, scale) {
  const intDigits = int.replace(/^0+(?=\d)/, "") || "0";
  const fracDigits = scale > 0 ? frac.padEnd(scale, "0").slice(0, scale) : "";
  const isZero = /^0+$/.test(intDigits + fracDigits);
  return `${sign === "-" && !isZero ? "-" : ""}${intDigits}${scale > 0 ? `.${fracDigits}` : ""}`;
}

function fromString(field, text) {
  const { scale } = shape(field);
  const match = DECIMAL_TEXT.exec(text);
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) return null;
  const [, sign, int, frac = ""] = match;
  if (frac.replace(/0+$/, "").length > scale) {
    throw new CastError(`${JSON.stringify(text)} has more than ${scale} decimal place${scale === 1 ? "" : "s"}`, { fieldType: "decimal", value: text });
  }
  return canonical(sign, int, frac, scale);
}

function fromNumber(field, value) {
  if (!Number.isFinite(value)) return null;
  const { scale } = shape(field);
  // Half away from zero, on the decimal text JavaScript would print, not on the binary value:
  // 1.005 prints as "1.005" and rounds to "1.01" (toFixed(2) would give "1.00").
  const text = Math.abs(value).toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
  const [int, frac = ""] = text.split(".");
  let digits = BigInt(int + frac.padEnd(scale, "0").slice(0, scale));
  if (frac.length > scale && Number(frac[scale]) >= 5) digits += 1n;
  return fromScaledInteger(value < 0 ? -digits : digits, scale);
}

/** The integer `digits` divided by 10^scale, as canonical text. */
function fromScaledInteger(digits, scale) {
  const negative = digits < 0n;
  const text = (negative ? -digits : digits).toString().padStart(scale + 1, "0");
  const int = scale > 0 ? text.slice(0, -scale) : text;
  const frac = scale > 0 ? text.slice(-scale) : "";
  return canonical(negative ? "-" : "", int, frac, scale);
}

/** Canonical text -> the integer SQLite stores (exact: at most 15 digits, under 2^53). */
export function toScaledInteger(text, scale) {
  const [int, frac = ""] = text.replace("-", "").split(".");
  const n = Number(int + frac.padEnd(scale, "0"));
  return text.startsWith("-") ? -n : n;
}

export const decimalType = {
  name: "decimal",

  validateOptions(field) {
    const errors = [];
    const { precision, scale } = shape(field);
    if (!Number.isInteger(precision) || precision < 1 || precision > MAX_DECIMAL_PRECISION) {
      errors.push(`decimal field \`precision\` must be an integer from 1 to ${MAX_DECIMAL_PRECISION} (the digits SQLite keeps exactly)`);
    }
    if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
      errors.push("decimal field `scale` must be an integer from 0 to `precision`");
    }
    for (const bound of ["min", "max"]) {
      if (field[bound] !== undefined) {
        try {
          if (decimalType.cast(field, field[bound]) === undefined) throw new Error();
        } catch {
          errors.push(`decimal field \`${bound}\` must be a decimal value (a string like "0.00", or a number)`);
        }
      }
    }
    return errors;
  },

  validate(field, value) {
    const { precision, scale } = shape(field);
    if (typeof value !== "string" || !DECIMAL_TEXT.test(value)) {
      return [`expected a decimal value like "12.50", got ${JSON.stringify(value)}`];
    }
    const errors = [];
    const intDigits = value.replace("-", "").split(".")[0].replace(/^0+/, "");
    if (intDigits.length > precision - scale) {
      errors.push(`must have at most ${precision - scale} digit${precision - scale === 1 ? "" : "s"} before the decimal point (precision ${precision}, scale ${scale})`);
    }
    const asNumber = (text) => toScaledInteger(decimalType.cast(field, text), scale);
    if (field.min !== undefined && asNumber(value) < asNumber(field.min)) errors.push(`must be >= ${decimalType.cast(field, field.min)} (got ${value})`);
    if (field.max !== undefined && asNumber(value) > asNumber(field.max)) errors.push(`must be <= ${decimalType.cast(field, field.max)} (got ${value})`);
    return errors;
  },

  cast(field, value) {
    let result = null;
    if (typeof value === "string") result = fromString(field, value);
    else if (typeof value === "number") result = fromNumber(field, value);
    else if (typeof value === "bigint") result = fromScaledInteger(value * 10n ** BigInt(shape(field).scale), shape(field).scale);
    if (result === null) {
      throw new CastError(`cannot cast ${typeof value === "bigint" ? `${value}n` : JSON.stringify(value)} to decimal`, { fieldType: "decimal", value });
    }
    return result;
  },

  /** The value as the database stores it - resolved per dialect when the query is bound. */
  toStorage(field, value) {
    const { scale } = shape(field);
    return new DialectValue((dialect) => (dialect === "sqlite" ? toScaledInteger(value, scale) : value));
  },

  /** The stored value back to canonical text: SQLite gives the scaled integer, Postgres text. */
  fromStorage(field, value, dialect) {
    const { scale } = shape(field);
    if (dialect === "sqlite" && typeof value === "number") return fromScaledInteger(BigInt(Math.round(value)), scale);
    if (dialect === "sqlite" && typeof value === "bigint") return fromScaledInteger(value, scale);
    return value;
  },
};
