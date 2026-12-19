/** True when reads of `model`'s rows need exact integers (it has a bigint field). */
export declare function needsExactIntegers(model: any): any;
/** True when `db` is SQLite and any of `models` needs exact integers. */
export declare function exactIntegersOn(db: any, ...models: any[]): boolean;
/** A Knex query reading `models`' rows, asking for exact integers when it must. */
export declare function withExactIntegers(query: any, db: any, ...models: any[]): any;
