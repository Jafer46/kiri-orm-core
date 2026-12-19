/**
 * `Model.query(sql\`...\`, { with })` (since 0.4.0): a hand-written query whose rows come back as
 * the model's documents, cast exactly as find() casts them.
 *
 * - Columns are matched to fields by column name. A row that lacks some of the model's columns is
 *   a partial document, like one read with `select`: only the computed fields whose dependencies
 *   it holds are defined, and saving it writes only fields it holds and you changed.
 * - Any other column (`count(c.id) as comment_count`) is kept on the document, read-only and
 *   uncast, under its camelCased name (`commentCount`). It is never saved. A name that would hide a
 *   field, computed field or relation of the model is refused: alias it.
 * - The primary key column must be in the result - a document is saved, deleted and identity-mapped
 *   by it.
 * - The SQL runs exactly as written: default scopes and soft delete are not added to it.
 */
export declare const QUERY_OPTIONS: Set<string>;
/** Columns that aren't fields, per record: their names, so a reused (identity-mapped) document gets them too. */
export declare const EXTRA_COLUMNS: unique symbol;
export declare function assertQueryArgs(model: any, fragment: any, options: any): void;
/**
 * @param {{ conn: import('knex').Knex, model: object, fragment: object, options: object,
 *   fieldTypeRegistry: object, modelRegistry: object|null, documents: boolean }} args
 */
export declare function runSqlQuery({ conn, model, fragment, options, fieldTypeRegistry, modelRegistry, documents }: {
    conn: import('knex').Knex;
    model: object;
    fragment: object;
    options: object;
    fieldTypeRegistry: object;
    modelRegistry: object | null;
    documents: boolean;
}): Promise<Record<string, unknown>[]>;
/** Copies a record's extra columns onto the document it became (an identity-mapped one may be another object). */
export declare function carryExtras(record: any, doc: any): any;
