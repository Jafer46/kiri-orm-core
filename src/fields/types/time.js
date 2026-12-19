import { CastError } from "../errors.js";

/**
 * `time` - a time of day without a date or a time zone (since 0.4.0): opening hours, a daily
 * schedule. Its value is text in canonical form, "HH:MM:SS" with an optional fraction of up to 6
 * digits ("09:30:00", "23:59:59.25"), so it sorts and compares correctly as text on both databases.
 *
 * Input: "9:30", "09:30", "09:30:00", "09:30:00.250" (trailing zeros of a fraction are dropped).
 * A Date is refused: which time it shows depends on a time zone, the mistake this type avoids.
 *
 * Storage: Postgres `time` (without time zone); SQLite text.
 */
const TIME_RE = /^\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*$/;

function canonical(text) {
  const match = TIME_RE.exec(text);
  if (!match) return null;
  const [, h, m, s = "00", fraction = ""] = match;
  if (Number(h) > 23 || Number(m) > 59 || Number(s) > 59) return null;
  const frac = fraction.replace(/0+$/, "");
  return `${h.padStart(2, "0")}:${m}:${s}${frac ? `.${frac}` : ""}`;
}

export const timeType = {
  name: "time",

  validate(field, value) {
    if (typeof value !== "string" || canonical(value) !== value) {
      return [`expected a time of day like "09:30:00", got ${JSON.stringify(value)}`];
    }
    const errors = [];
    if (field.min !== undefined && value < canonical(String(field.min))) errors.push(`must be at or after ${canonical(String(field.min))} (got ${value})`);
    if (field.max !== undefined && value > canonical(String(field.max))) errors.push(`must be at or before ${canonical(String(field.max))} (got ${value})`);
    return errors;
  },

  validateOptions(field) {
    const errors = [];
    for (const bound of ["min", "max"]) {
      if (field[bound] !== undefined && (typeof field[bound] !== "string" || canonical(field[bound]) === null)) {
        errors.push(`time field \`${bound}\` must be a time like "09:00"`);
      }
    }
    return errors;
  },

  cast(field, value) {
    const result = typeof value === "string" ? canonical(value) : null;
    if (result === null) {
      const hint = value instanceof Date ? " (a Date depends on a time zone: give the time as text, e.g. \"09:30\")" : "";
      throw new CastError(`cannot cast ${value instanceof Date ? "a Date" : JSON.stringify(value)} to time${hint}`, { fieldType: "time", value });
    }
    return result;
  },
};
