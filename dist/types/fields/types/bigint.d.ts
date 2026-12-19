import { DialectValue } from "../storage.js";
export declare const bigintType: {
    name: string;
    validateOptions(field: any): string[];
    validate(field: any, value: any): string[];
    cast(field: any, value: any): bigint;
    /** Postgres gets the digits as text (exact whatever the driver does with a BigInt); SQLite binds the BigInt. */
    toStorage(field: any, value: any): DialectValue;
    fromStorage(field: any, value: any): any;
};
