/**
 * The `sql` template tag (since 0.4.0): a hand-written query whose values are always bound
 * parameters, never pasted into the SQL text.
 *
 * ```js
 * const min = 10;
 * const hot = sql`views > ${min}`;                              // a fragment: compose it
 * await Post.query(sql`select * from post where ${hot} order by ${sql.id("views")} desc`);
 * sql`id in (${[1, 2, 3]})`                                     // an array: one parameter per item
 * sql`select ${sql.join([sql.id("a"), sql.id("b")], ", ")} from t`
 * sql`order by created_at ${sql.raw(desc ? "desc" : "asc")}`    // raw text: never user input
 * ```
 *
 * What may go in a `${...}`:
 * - a value: string, number, bigint, boolean, null, Date, Buffer / Uint8Array - one bound parameter.
 *   On SQLite a Date is bound as epoch milliseconds and a boolean as 1 / 0, the forms kiri stores
 *   them in, so `where created_at > ${date}` compares like a filter does.
 * - an array of values: a comma-separated parameter list (`in (${ids})`). An empty array throws -
 *   `in ()` is not SQL, and no stand-in means the same thing under `in` and `not in`.
 * - another `sql` fragment, `sql.id(name)`, `sql.join(list, separator)` or `sql.raw(text)`.
 * Anything else (undefined, a plain object, a function) throws: it is almost always a mistake, and
 * guessing its SQL form would hide that.
 *
 * Rendered to Knex's raw form (`?` parameters, `??` identifiers), so it runs on any connection or
 * transaction Knex does; a literal `?` in the SQL text (Postgres' jsonb `?` operator) is kept as is.
 */
declare const FRAGMENT: unique symbol;
export declare class SqlFragment {
    parts: any;
    constructor(parts: any);
    get [FRAGMENT](): boolean;
    /** For debugging: the SQL text with `?` / `??` placeholders and the values bound to them. */
    toSQL(dialect?: string): {
        text: string;
        bindings: any[];
    };
}
/** True for anything built by `sql`, `sql.id`, `sql.join` or `sql.raw`. */
export declare function isSqlFragment(value: any): value is SqlFragment;
/**
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {SqlFragment}
 */
export declare function sql(strings: TemplateStringsArray, ...values: unknown[]): SqlFragment;
export declare namespace sql {
    var id: (name: any) => SqlFragment;
    var raw: (text: any) => SqlFragment;
    var join: (list: any, separator?: string) => SqlFragment;
}
/**
 * The fragment as `{ text, bindings }` for `knex.raw(text, bindings)`.
 * @param {SqlFragment} fragment
 * @param {"sqlite"|"postgres"} dialect
 */
export declare function renderSql(fragment: SqlFragment, dialect: "sqlite" | "postgres"): {
    text: string;
    bindings: any[];
};
/** The dialect name renderSql() takes, for a Knex connection or transaction. */
export declare function sqlDialectOf(db: any): "postgres" | "sqlite";
export {};
