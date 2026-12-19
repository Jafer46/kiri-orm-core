import { dialectOfClient } from "../fields/storage.js";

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
const FRAGMENT = Symbol("kiri.sql");

export class SqlFragment {
  constructor(parts) {
    this.parts = parts; // [{ text }, { value }, { id }, { fragment }]
    Object.freeze(this);
  }
  get [FRAGMENT]() {
    return true;
  }
  /** For debugging: the SQL text with `?` / `??` placeholders and the values bound to them. */
  toSQL(dialect = "postgres") {
    return renderSql(this, dialect);
  }
}

/** True for anything built by `sql`, `sql.id`, `sql.join` or `sql.raw`. */
export function isSqlFragment(value) {
  return value instanceof SqlFragment;
}

/**
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {SqlFragment}
 */
export function sql(strings, ...values) {
  if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
    throw new TypeError("sql is a template tag: write sql`select ...`, not sql(\"select ...\") (for trusted text use sql.raw())");
  }
  const parts = [];
  for (let i = 0; i < strings.length; i++) {
    if (strings[i] !== "") parts.push({ text: strings[i] });
    if (i < values.length) parts.push(valuePart(values[i], i));
  }
  return new SqlFragment(parts);
}

/** An identifier - a table or column name - quoted for the database. `"post.title"` quotes both parts. */
sql.id = function id(name) {
  if (typeof name !== "string" || name === "") throw new TypeError("sql.id() takes a non-empty table or column name");
  return new SqlFragment([{ id: name }]);
};

/**
 * Trusted SQL text, inserted as written. Never pass it anything a user typed: it is the one way to
 * put text into the query unbound.
 */
sql.raw = function raw(text) {
  if (typeof text !== "string") throw new TypeError("sql.raw() takes a string");
  return new SqlFragment(text === "" ? [] : [{ text }]);
};

/** Fragments or values joined with `separator` (default ", "; a string is trusted text, or a fragment). */
sql.join = function join(list, separator = ", ") {
  if (!Array.isArray(list)) throw new TypeError("sql.join() takes an array");
  const sep = typeof separator === "string" ? { text: separator } : isSqlFragment(separator) ? { fragment: separator } : null;
  if (sep === null) throw new TypeError("sql.join(): the separator must be a string or an sql fragment");
  const parts = [];
  list.forEach((item, i) => {
    if (i > 0 && (sep.text === undefined || sep.text !== "")) parts.push(sep);
    parts.push(valuePart(item, i));
  });
  return new SqlFragment(parts);
};

function valuePart(value, index) {
  if (isSqlFragment(value)) return { fragment: value };
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new TypeError(`sql: value #${index + 1} is an empty array - "in ()" is not valid SQL; check for an empty list before querying`);
    }
    value.forEach((item, i) => checkValue(item, `value #${index + 1}, item ${i}`));
    return { list: value };
  }
  checkValue(value, `value #${index + 1}`);
  return { value };
}

function checkValue(value, where) {
  if (value === null) return;
  switch (typeof value) {
    case "string":
    case "bigint":
    case "boolean":
      return;
    case "number":
      if (Number.isFinite(value)) return;
      throw new TypeError(`sql: ${where} is ${value}, which no database column holds`);
    case "object":
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new TypeError(`sql: ${where} is an invalid Date`);
        return;
      }
      if (value instanceof Uint8Array) return; // Buffer included
  }
  const shown = value === undefined ? "undefined" : typeof value === "object" ? "a plain object" : `a ${typeof value}`;
  throw new TypeError(
    `sql: ${where} is ${shown}, which can't be bound as a parameter. Pass a string, number, bigint, boolean, null, Date or Buffer ` +
      `(JSON.stringify() an object yourself), an array of those, or an sql fragment.`
  );
}

/**
 * The fragment as `{ text, bindings }` for `knex.raw(text, bindings)`.
 * @param {SqlFragment} fragment
 * @param {"sqlite"|"postgres"} dialect
 */
export function renderSql(fragment, dialect) {
  const bindings = [];
  const text = render(fragment, dialect, bindings);
  return { text, bindings };
}

function render(fragment, dialect, bindings) {
  let out = "";
  for (const part of fragment.parts) {
    if (part.text !== undefined) out += part.text.replace(/\?/g, "\\?"); // a literal ?, not a parameter
    else if (part.id !== undefined) {
      out += "??";
      bindings.push(part.id);
    } else if (part.fragment !== undefined) out += render(part.fragment, dialect, bindings);
    else if (part.list !== undefined) {
      out += part.list.map(() => "?").join(", ");
      for (const item of part.list) bindings.push(bindValue(item, dialect));
    } else {
      out += "?";
      bindings.push(bindValue(part.value, dialect));
    }
  }
  return out;
}

function bindValue(value, dialect) {
  if (dialect === "sqlite") {
    if (value instanceof Date) return value.getTime();
    if (typeof value === "boolean") return value ? 1 : 0;
  }
  return value;
}

/** The dialect name renderSql() takes, for a Knex connection or transaction. */
export function sqlDialectOf(db) {
  return dialectOfClient(db.client) === "sqlite" ? "sqlite" : "postgres";
}
