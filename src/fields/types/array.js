import { CastError } from "../errors.js";
import { DialectValue } from "../storage.js";
import { charType } from "./char.js";
import { textType } from "./text.js";
import { integerType } from "./integer.js";
import { floatType } from "./float.js";
import { booleanType } from "./boolean.js";
import { uuidType } from "./uuid.js";

/**
 * `array` - a list of values of one type (since 0.4.0), the same on both databases:
 *
 *   tags: { type: "array", of: "char" }              // ["urgent", "billing"]
 *   scores: { type: "array", of: "integer" }
 *
 *   await Post.find([["tags", "contains", "urgent"]])   // the arrays holding "urgent"
 *
 * `of`: char, text, integer, float, boolean or uuid. Elements are cast and validated like a field of
 * that type (`maxLength` applies to a char element); `null` elements are refused, and order is kept.
 *
 * Storage: Postgres a native array column (`varchar(255)[]`, `integer[]`, ...), written as an array
 * literal and compared with `@>`; SQLite the array as JSON text, compared with json_each(). The same
 * values and the same results on both. In a filter: `=` / `!=` (the whole array, in order) and
 * `contains` (holds this element). A document notices in-place changes (`doc.tags.push("x")`).
 */
export const ARRAY_ELEMENT_TYPES = { char: charType, text: textType, integer: integerType, float: floatType, boolean: booleanType, uuid: uuidType };

/** The field an element is checked as. */
export const elementField = (field) => ({ type: field.of, required: true, unique: false, index: false, ...(field.of === "char" && field.maxLength !== undefined ? { maxLength: field.maxLength } : {}) });

/** The Postgres column type: "integer[]", "varchar(255)[]", ... */
export function postgresArrayType(field) {
  const base = { char: `varchar(${field.maxLength ?? 255})`, text: "text", integer: "integer", float: "double precision", boolean: "boolean", uuid: "uuid" }[field.of];
  return `${base}[]`;
}

/** A Postgres array literal: {"a","b\"c",NULL} - every element quoted, so no value can break out of it. */
export function postgresArrayLiteral(values) {
  return `{${values.map((v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

/** Parses a Postgres array literal of a one-dimensional array, for element types pg returns as text. */
function parsePostgresLiteral(text) {
  if (text === "{}") return [];
  const items = [];
  let i = 1;
  while (i < text.length - 1) {
    if (text[i] === '"') {
      let value = "";
      i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        value += text[i++];
      }
      items.push(value);
      i += 2; // closing quote and the comma
    } else {
      const end = text.indexOf(",", i) === -1 ? text.length - 1 : Math.min(text.indexOf(",", i), text.length - 1);
      const raw = text.slice(i, end);
      items.push(raw === "NULL" ? null : raw);
      i = end + 1;
    }
  }
  return items;
}

export const arrayType = {
  name: "array",

  validateOptions(field) {
    if (!Object.prototype.hasOwnProperty.call(ARRAY_ELEMENT_TYPES, field.of)) {
      return [`array field needs \`of\`: one of ${Object.keys(ARRAY_ELEMENT_TYPES).join(", ")}`];
    }
    if (field.maxItems !== undefined && (!Number.isInteger(field.maxItems) || field.maxItems < 0)) {
      return ["array field `maxItems` must be a whole number"];
    }
    return [];
  },

  validate(field, value) {
    if (!Array.isArray(value)) return [`expected an array, got ${JSON.stringify(value)}`];
    if (field.maxItems !== undefined && value.length > field.maxItems) return [`must have at most ${field.maxItems} items (got ${value.length})`];
    const element = elementField(field);
    const typeDef = ARRAY_ELEMENT_TYPES[field.of];
    for (let i = 0; i < value.length; i++) {
      if (value[i] === null || value[i] === undefined) return [`item ${i} is empty: an array holds no null items`];
      const errors = typeDef.validate(element, value[i]);
      if (errors.length > 0) return errors.map((e) => `item ${i}: ${e}`);
    }
    return [];
  },

  cast(field, value) {
    if (!Array.isArray(value)) {
      throw new CastError(`cannot cast ${JSON.stringify(value)} to an array of ${field.of}`, { fieldType: "array", value });
    }
    const element = elementField(field);
    const typeDef = ARRAY_ELEMENT_TYPES[field.of];
    return value.map((item) => (item === null || item === undefined ? item : typeDef.cast(element, item)));
  },

  toStorage(field, value) {
    return new DialectValue((dialect) => (dialect === "postgres" ? postgresArrayLiteral(value) : JSON.stringify(value)));
  },

  fromStorage(field, value, dialect) {
    if (typeof value !== "string") return value; // pg parsed it already
    return dialect === "postgres" ? parsePostgresLiteral(value) : JSON.parse(value);
  },
};

/** One element as it is bound in a `contains` filter. */
export function elementForFilter(field, value) {
  const element = elementField(field);
  const cast = ARRAY_ELEMENT_TYPES[field.of].cast(element, value);
  return cast;
}
