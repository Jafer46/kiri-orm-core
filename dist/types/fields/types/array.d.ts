import { DialectValue } from "../storage.js";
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
export declare const ARRAY_ELEMENT_TYPES: {
    char: {
        name: string;
        validateOptions(field: any): string[];
        validate(field: any, value: any): string[];
        cast(field: any, value: any): string;
    };
    text: {
        name: string;
        validateOptions(field: any): string[];
        validate(field: any, value: any): string[];
        cast(field: any, value: any): string;
    };
    integer: {
        name: string;
        validateOptions(field: any): string[];
        validate(field: any, value: any): string[];
        cast(field: any, value: any): number;
    };
    float: {
        name: string;
        validateOptions(field: any): string[];
        validate(field: any, value: any): string[];
        cast(field: any, value: any): number;
    };
    boolean: {
        name: string;
        validate(field: any, value: any): string[];
        cast(field: any, value: any): boolean;
    };
    uuid: {
        name: string;
        validate(field: any, value: any): string[];
        cast(field: any, value: any): string;
    };
};
/** The field an element is checked as. */
export declare const elementField: (field: any) => {
    type: any;
    required: boolean;
    unique: boolean;
    index: boolean;
    maxLength?: any;
};
/** The Postgres column type: "integer[]", "varchar(255)[]", ... */
export declare function postgresArrayType(field: any): string;
/** A Postgres array literal: {"a","b\"c",NULL} - every element quoted, so no value can break out of it. */
export declare function postgresArrayLiteral(values: any): string;
export declare const arrayType: {
    name: string;
    validateOptions(field: any): string[];
    validate(field: any, value: any): any;
    cast(field: any, value: any): any[];
    toStorage(field: any, value: any): DialectValue;
    fromStorage(field: any, value: any, dialect: any): any;
};
/** One element as it is bound in a `contains` filter. */
export declare function elementForFilter(field: any, value: any): any;
