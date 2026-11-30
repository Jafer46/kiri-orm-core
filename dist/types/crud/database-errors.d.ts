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
export declare class DatabaseConstraintError extends Error {
    model: string;
    fields: string[];
    columns: string[];
    constraint: string | null;
    code: any;
    /**
     * @param {string} message
     * @param {{ model: string, fields?: string[], columns?: string[], constraint?: string|null, cause: any }} info
     */
    constructor(message: string, { model, fields, columns, constraint, cause }: {
        model: string;
        fields?: string[];
        columns?: string[];
        constraint?: string | null;
        cause: any;
    });
}
/** A row with the same value(s) for a unique key exists already. `fields` names them when known. */
export declare class UniqueViolationError extends DatabaseConstraintError {
}
/** A foreign key points at a row that doesn't exist (on insert/update) - or one is still referenced. */
export declare class ForeignKeyViolationError extends DatabaseConstraintError {
}
/** A required (NOT NULL) column got no value - usually a raw write or a column added outside the ORM. */
export declare class NotNullViolationError extends DatabaseConstraintError {
}
/** A CHECK constraint failed - e.g. an enum column's allowed values. */
export declare class CheckViolationError extends DatabaseConstraintError {
}
/**
 * A value doesn't fit its column's type (since 0.2.0) - e.g. 3000000000 in an `integer` column on
 * Postgres, which holds 32 bits there. Postgres reports no column for it, so `fields` is empty.
 */
export declare class OutOfRangeError extends DatabaseConstraintError {
}
/**
 * The ORM error for a driver's constraint error, or the error unchanged. Columns are read from
 * Postgres' `detail` ("Key (org_id, email)=(1, a@x) already exists.", or `column` for NOT NULL)
 * and from SQLite's message ("UNIQUE constraint failed: member.org_id, member.email"), then mapped
 * back to field names.
 *
 * @param {any} error
 * @param {import('../models/define-model.js').ModelDescriptor} model
 */
export declare function translateDatabaseError(error: any, model: import('../models/define-model.js').ModelDescriptor): any;
/** Runs `fn`, translating a constraint error it throws. */
export declare function translatingErrors(model: any, fn: any): Promise<any>;
