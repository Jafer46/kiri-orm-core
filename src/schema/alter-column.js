import { sqliteWritableColumns } from "./columns.js";
import { buildColumn, storedDefault as storedColumnDefault } from "./build-column.js";
import { defaultColumnBuilderRegistry } from "./default-column-builders.js";

/**
 * The column options a migration can change in place (since 0.2.0), compared between a field's
 * recorded descriptor and its current one. Everything else about a column is either its type
 * (never auto-migrated) or JS-side only (validation, casting).
 *
 * @param {import('../fields/define-field.js').FieldDescriptor} field
 */
export function columnOptions(field) {
  return {
    required: Boolean(field.required),
    unique: Boolean(field.unique),
    index: Boolean(field.index),
    default: field.default === undefined || typeof field.default === "function" ? null : field.default,
    maxLength: field.type === "char" ? field.maxLength ?? 255 : null,
    values: field.type === "enum" ? [...(field.values ?? [])] : null,
  };
}

/** The names of the options that differ between two descriptors of the same field. */
export function changedColumnOptions(from, to) {
  const a = columnOptions(from);
  const b = columnOptions(to);
  const same = (key) =>
    key === "values" ? JSON.stringify([...(a.values ?? [])].sort()) === JSON.stringify([...(b.values ?? [])].sort()) : JSON.stringify(a[key]) === JSON.stringify(b[key]);
  return Object.keys(a).filter((key) => !same(key));
}

const isSqlite = (db) => String(db.client.config?.client ?? "").includes("sqlite");

/**
 * Changes one column from field descriptor `from` to `to`: NOT NULL, DEFAULT, varchar length,
 * an enum's allowed values (its CHECK), and the column's single-field unique / index. Used by
 * generated migrations (the `alterColumn` helper), because Knex's own `.alter()` can't do this on
 * either database: on Postgres it emits invalid SQL for an enum, and on SQLite it keeps the old
 * CHECK next to the new one.
 *
 * - Postgres: plain ALTER COLUMN / constraint statements, in place.
 * - SQLite: the table is rebuilt with only this column's definition replaced (create a copy, copy
 *   the rows, drop, rename, recreate the indexes). Foreign key enforcement must be off for that
 *   (SQLite would otherwise run ON DELETE actions for the dropped table) - it is inside the
 *   migration runner's transaction. Called outside a transaction, this turns it off around its
 *   own transaction and checks the foreign keys before committing.
 *
 * Making a column required with a static default first fills existing NULLs with the default;
 * otherwise a constraint the existing rows break (NULLs, duplicates, an enum value no longer
 * allowed, text longer than the new length on Postgres) fails the statement, and the migration
 * rolls back.
 *
 * @param {import('knex').Knex} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {import('../fields/define-field.js').FieldDescriptor} from
 * @param {import('../fields/define-field.js').FieldDescriptor} to
 * @param {import('./column-builder-registry.js').ColumnBuilderRegistry} [registry]
 */
export async function alterColumn(db, tableName, columnName, from, to, registry = defaultColumnBuilderRegistry) {
  const changed = new Set(changedColumnOptions(from, to));
  if (changed.size === 0) return;
  const next = columnOptions(to);

  if (changed.has("required") && next.required && next.default !== null) {
    await db(tableName).whereNull(columnName).update({ [columnName]: storedDefault(db, to) });
  }

  const definitionChanges = ["required", "default", "maxLength", "values"].filter((key) => changed.has(key));
  if (definitionChanges.length > 0) {
    if (isSqlite(db)) {
      // varchar(n) isn't enforced by SQLite: a length change alone needs no rebuild.
      if (!(definitionChanges.length === 1 && definitionChanges[0] === "maxLength")) {
        await rebuildSqliteColumn(db, tableName, columnName, to, registry);
      }
    } else {
      await alterPostgresColumn(db, tableName, columnName, definitionChanges, to);
    }
  }

  if (changed.has("unique")) {
    await db.schema.alterTable(tableName, (table) => (next.unique ? table.unique([columnName]) : table.dropUnique([columnName])));
  }
  if (changed.has("index")) {
    await db.schema.alterTable(tableName, (table) => (next.index ? table.index([columnName]) : table.dropIndex([columnName])));
  }
}

const storedDefault = (db, field) => storedColumnDefault(isSqlite(db), field);

/** A value as an SQL literal (DDL can't take bound parameters). */
const literal = (db, value) => db.raw("?", [value]).toQuery();

async function alterPostgresColumn(db, tableName, columnName, changes, to) {
  const target = `${quote(tableName)}`;
  const column = quote(columnName);
  const next = columnOptions(to);
  for (const change of changes) {
    if (change === "required") {
      await db.raw(`alter table ${target} alter column ${column} ${next.required ? "set" : "drop"} not null`);
    } else if (change === "default") {
      await db.raw(
        next.default === null
          ? `alter table ${target} alter column ${column} drop default`
          : `alter table ${target} alter column ${column} set default ${literal(db, storedDefault(db, to))}`
      );
    } else if (change === "maxLength") {
      await db.raw(`alter table ${target} alter column ${column} type varchar(${Number(next.maxLength)})`);
    } else if (change === "values") {
      // Knex creates an enum's CHECK unnamed (Postgres calls it <table>_<column>_check, but a table
      // renamed since keeps the old name): find it by the one column it covers.
      const { rows } = await db.raw(
        `select con.conname from pg_constraint con
           join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any(con.conkey)
          where con.conrelid = ?::regclass and con.contype = 'c' and att.attname = ? and array_length(con.conkey, 1) = 1`,
        [quote(tableName), columnName]
      );
      for (const { conname } of rows) await db.raw(`alter table ${target} drop constraint ${quote(conname)}`);
      const list = next.values.map((v) => literal(db, v)).join(", ");
      await db.raw(`alter table ${target} add constraint ${quote(`${tableName}_${columnName}_check`)} check (${column} in (${list}))`);
    }
  }
}

const quote = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;

async function rebuildSqliteColumn(db, tableName, columnName, to, registry) {
  const inTransaction = db.isTransaction === true;
  const foreignKeysOn = Number((await db.raw("PRAGMA foreign_keys"))[0]?.foreign_keys) === 1;
  if (foreignKeysOn && inTransaction) {
    throw new Error(
      `alterColumn("${tableName}", "${columnName}") on SQLite rebuilds the table, which with foreign keys enforced would run ` +
        `ON DELETE actions on every table referencing it. Inside a transaction that can't be turned off: run it through the ` +
        `migration runner (migrate:up), or on the connection itself.`
    );
  }
  if (!inTransaction) {
    if (foreignKeysOn) await db.raw("PRAGMA foreign_keys = OFF");
    try {
      await db.transaction(async (trx) => {
        await rebuild(trx);
        const violations = await trx.raw("PRAGMA foreign_key_check");
        if (violations.length > 0) throw new Error(`alterColumn("${tableName}", "${columnName}"): the rebuilt table breaks ${violations.length} foreign key reference(s)`);
      });
    } finally {
      if (foreignKeysOn) await db.raw("PRAGMA foreign_keys = ON");
    }
    return;
  }
  await rebuild(db);

  async function rebuild(conn) {
    const master = await conn.raw(`select type, name, sql from sqlite_master where tbl_name = ? and sql is not null`, [tableName]);
    const tableRow = master.find((row) => row.type === "table");
    if (!tableRow) throw new Error(`alterColumn: table "${tableName}" doesn't exist`);
    const indexes = master.filter((row) => row.type === "index").map((row) => row.sql);
    const triggers = master.filter((row) => row.type === "trigger").map((row) => row.sql);

    const open = tableRow.sql.indexOf("(");
    const close = tableRow.sql.lastIndexOf(")");
    const parts = splitTopLevel(tableRow.sql.slice(open + 1, close));
    const at = parts.findIndex((part) => leadingIdentifier(part)?.toLowerCase() === columnName.toLowerCase());
    if (at === -1) throw new Error(`alterColumn: column "${columnName}" not found in table "${tableName}"`);
    parts[at] = columnDefinition(conn, columnName, to, registry);

    const temp = `_kiri_alter_${tableName}`;
    await conn.raw(`create table ${quote(temp)} (${parts.join(", ")})${tableRow.sql.slice(close + 1)}`);
    // Only stored columns are copied: a generated one is computed again by the new table (since 0.4.0).
    const copied = (await sqliteWritableColumns(conn, tableName)).map(quote).join(", ");
    await conn.raw(`insert into ${quote(temp)} (${copied}) select ${copied} from ${quote(tableName)}`);
    await conn.raw(`drop table ${quote(tableName)}`);
    await conn.raw(`alter table ${quote(temp)} rename to ${quote(tableName)}`);
    for (const sql of [...indexes, ...triggers]) await conn.raw(sql);
  }
}

/** One column's definition as Knex would write it in a CREATE TABLE, without unique/index (separate statements). */
function columnDefinition(db, columnName, field, registry) {
  const { sql } = db.schema
    .createTable("__kiri_column", (table) => {
      buildColumn(table, columnName, { ...field, unique: false, index: false, primary: false }, registry);
    })
    .toSQL()[0];
  return sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")")).trim();
}

/** Splits a CREATE TABLE body at its top-level commas, respecting quotes and parentheses. */
export function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let quoteChar = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoteChar) {
      if (ch === quoteChar) {
        if (body[i + 1] === quoteChar && quoteChar !== "]") i++;
        else quoteChar = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quoteChar = ch;
    else if (ch === "[") quoteChar = "]";
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter(Boolean);
}

/** The column name a definition starts with, or null for a table constraint (PRIMARY KEY, FOREIGN KEY, ...). */
function leadingIdentifier(part) {
  const quoted = /^(["`])((?:[^"`]|\1\1)*)\1/.exec(part) ?? /^\[([^\]]*)\]/.exec(part);
  if (quoted) return quoted[2] ?? quoted[1];
  const bare = /^([A-Za-z_][\w$]*)/.exec(part);
  if (!bare) return null;
  return /^(constraint|primary|foreign|unique|check)$/i.test(bare[1]) ? null : bare[1];
}
