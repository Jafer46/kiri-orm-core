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
export declare const binaryType: {
    name: string;
    validateOptions(field: any): string[];
    validate(field: any, value: any): string[];
    cast(field: any, value: any): any;
};
