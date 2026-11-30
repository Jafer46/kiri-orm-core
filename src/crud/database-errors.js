/**
 * Constraint violations reported by the database, as the same errors on both databases (since 0.2.0).
 *
 *   try { await User.create({ email }) }
 *   catch (error) {
 *     if (error instanceof UniqueViolationError) return reply(409, `${error.fields.join(", ")} already taken`);
 *     throw error;
 *   }
 *
 * Before 0.2.0 the driver's own error came through: `code` "23505" with a `detail` on Postgres,
 * "SQLITE_CONSTRAINT_UNIQUE" with a message on SQLite. These errors keep the driver's `code`
 * (so existing `error.code === "23505"` checks still work) and its error as `cause`.
 */
export class DatabaseConstraintError extends Error {
  /**
   * @param {string} message
   * @param {{ model: string, fields?: string[], columns?: string[], constraint?: string|null, cause: any }} info
   */
  constructor(message, { model, fields = [], columns = [], constraint = null, cause }) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.model = model;
    this.fields = fields;
    this.columns = columns;
    this.constraint = constraint;
    this.code = cause?.code;
  }
}

/** A row with the same value(s) for a unique key exists already. `fields` names them when known. */
export class UniqueViolationError extends DatabaseConstraintError {}
/** A foreign key points at a row that doesn't exist (on insert/update) - or one is still referenced. */
export class ForeignKeyViolationError extends DatabaseConstraintError {}
/** A required (NOT NULL) column got no value - usually a raw write or a column added outside the ORM. */
export class NotNullViolationError extends DatabaseConstraintError {}
/** A CHECK constraint failed - e.g. an enum column's allowed values. */
export class CheckViolationError extends DatabaseConstraintError {}
/**
 * A value doesn't fit its column's type (since 0.2.0) - e.g. 3000000000 in an `integer` column on
 * Postgres, which holds 32 bits there. Postgres reports no column for it, so `fields` is empty.
 */
export class OutOfRangeError extends DatabaseConstraintError {}

const PG = {
  "23505": UniqueViolationError,
  "23503": ForeignKeyViolationError,
  "23502": NotNullViolationError,
  "23514": CheckViolationError,
  "22003": OutOfRangeError,
};
const SQLITE = {
  SQLITE_CONSTRAINT_UNIQUE: UniqueViolationError,
  SQLITE_CONSTRAINT_PRIMARYKEY: UniqueViolationError,
  SQLITE_CONSTRAINT_FOREIGNKEY: ForeignKeyViolationError,
  SQLITE_CONSTRAINT_NOTNULL: NotNullViolationError,
  SQLITE_CONSTRAINT_CHECK: CheckViolationError,
};

/**
 * The ORM error for a driver's constraint error, or the error unchanged. Columns are read from
 * Postgres' `detail` ("Key (org_id, email)=(1, a@x) already exists.", or `column` for NOT NULL)
 * and from SQLite's message ("UNIQUE constraint failed: member.org_id, member.email"), then mapped
 * back to field names.
 *
 * @param {any} error
 * @param {import('../models/define-model.js').ModelDescriptor} model
 */
export function translateDatabaseError(error, model) {
  if (!error || error instanceof DatabaseConstraintError) return error;
  const ErrorClass = PG[error.code] ?? SQLITE[error.code];
  if (!ErrorClass) return error;

  let columns = [];
  if (typeof error.detail === "string") {
    const keyMatch = /Key \(([^)]+)\)=/.exec(error.detail);
    if (keyMatch) columns = keyMatch[1].split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
  }
  if (columns.length === 0 && typeof error.column === "string") columns = [error.column];
  if (columns.length === 0 && typeof error.message === "string") {
    const sqliteMatch = /constraint failed: (.+)$/i.exec(error.message);
    if (sqliteMatch && ErrorClass !== CheckViolationError) {
      columns = sqliteMatch[1].split(",").map((c) => c.trim().split(".").pop());
    }
  }
  const byColumn = Object.fromEntries(Object.entries(model.columns).map(([field, column]) => [column, field]));
  const fields = columns.map((c) => byColumn[c]).filter(Boolean);
  const constraint = error.constraint ?? null;

  const what = fields.length ? ` (${fields.join(", ")})` : "";
  const messages = {
    UniqueViolationError: `"${model.name}" already has a row with the same ${fields.length ? fields.join(" + ") : "unique key"}`,
    ForeignKeyViolationError: `"${model.name}": a foreign key${what} points at a row that doesn't exist`,
    NotNullViolationError: `"${model.name}": a required column${what} got no value`,
    CheckViolationError: `"${model.name}": a value breaks a check constraint${constraint ? ` (${constraint})` : ""}`,
    OutOfRangeError: `"${model.name}": a value is out of range for its column (${error.message})`,
  };
  return new ErrorClass(messages[ErrorClass.name], { model: model.name, fields, columns, constraint, cause: error });
}

/** Runs `fn`, translating a constraint error it throws. */
export async function translatingErrors(model, fn) {
  try {
    return await fn();
  } catch (error) {
    throw translateDatabaseError(error, model);
  }
}
