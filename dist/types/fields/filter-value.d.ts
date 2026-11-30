/**
 * The value a filter binds for a stored field, given its operator (since 0.2.0). Every filter path
 * uses it - domains, plain-object filters, the direct SQL path and Knex - so they can't disagree.
 *
 * Two types need more than cast-then-store:
 *
 * - `json`: bound as JSON text, exactly as writes store it (`JSON.stringify`). Before, an object
 *   reached SQLite's driver as an object (a TypeError), a string reached Postgres' jsonb as bare
 *   text (invalid JSON), and a string on SQLite never matched its stored JSON text. SQLite compares
 *   the text itself, so an object matches only with its keys in the stored order; Postgres' jsonb
 *   ignores key order.
 * - `decimal`: compared exactly. A value with more decimal places than the field's scale used to be
 *   rounded first (a number) or refused (a string), so `["price", "<", 2.001]` became `< 2.00` and
 *   left out a row at 2.00. See decimalFilterValue().
 *
 * @param {object} field - the field definition
 * @param {string} op - the domain operator ("=" for a plain-object filter)
 * @param {unknown} value - one value (a single item of an `in` list)
 * @param {import('./registry.js').FieldTypeRegistry} fieldTypeRegistry
 */
export declare function filterValue(field: object, op: string, value: unknown, fieldTypeRegistry: import('./registry.js').FieldTypeRegistry): any;
