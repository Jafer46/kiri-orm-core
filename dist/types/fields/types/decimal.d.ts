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
export declare const MAX_DECIMAL_PRECISION = 15;
/** Canonical text -> the integer SQLite stores (exact: at most 15 digits, under 2^53). */
export declare function toScaledInteger(text: any, scale: any): number;
export declare const decimalType: {
    name: string;
    validateOptions(field: any): string[];
    validate(field: any, value: any): string[];
    cast(field: any, value: any): string;
    /** The value as the database stores it - resolved per dialect when the query is bound. */
    toStorage(field: any, value: any): DialectValue;
    /** The stored value back to canonical text: SQLite gives the scaled integer, Postgres text. */
    fromStorage(field: any, value: any, dialect: any): any;
};
