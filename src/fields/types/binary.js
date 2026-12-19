import { CastError } from "../errors.js";

/**
 * `binary` - raw bytes (since 0.4.0): a file's content, a hash, a key. Its value is a Node Buffer.
 *
 * Input: a Buffer, any Uint8Array or ArrayBuffer (copied into a Buffer). Text is refused: whether
 * "abc" means its UTF-8 bytes, base64 or hex is yours to say - Buffer.from("abc", "base64").
 * `maxLength` limits the number of bytes.
 *
 * Storage: Postgres `bytea`, SQLite `blob`. In a filter it compares with `=`, `!=`, `in`, `not in`.
 * A document notices in-place changes (`doc.data[0] = 1`): its snapshot is a copy of the bytes.
 */
export const binaryType = {
  name: "binary",

  validateOptions(field) {
    if (field.maxLength !== undefined && (!Number.isInteger(field.maxLength) || field.maxLength < 1)) {
      return ["binary field `maxLength` must be a whole number of bytes, at least 1"];
    }
    return [];
  },

  validate(field, value) {
    if (!Buffer.isBuffer(value)) return [`expected bytes (a Buffer), got ${typeof value}`];
    if (field.maxLength !== undefined && value.length > field.maxLength) {
      return [`must be at most ${field.maxLength} bytes (got ${value.length})`];
    }
    return [];
  },

  cast(field, value) {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    if (value instanceof ArrayBuffer) return Buffer.from(value.slice(0));
    const hint = typeof value === "string" ? ' (text has no single byte form: use Buffer.from(text, "utf8" | "base64" | "hex"))' : "";
    throw new CastError(`cannot cast ${typeof value === "string" ? "a string" : JSON.stringify(value)} to binary${hint}`, { fieldType: "binary", value });
  },
};
