import { CACHEABLE_SQL_LENGTH } from "./limits.js";
import { SchemaChangedError } from "../crud/errors.js";

/**
 * pg adapter (since 0.3.0; the named statements are from 0.2.0's direct path).
 *
 * Rows come back as arrays (`rowMode: "array"`), with the column names from the result's field
 * list. Each SQL text gets a named prepared statement, parsed and planned once per connection;
 * `createConnection({ preparedStatements: false })` sends unnamed statements instead, for poolers
 * that don't keep a session per client (pgbouncer in transaction mode).
 *
 * Postgres keeps every named statement a session prepared until the session ends, so each pooled
 * connection holds at most POSTGRES_STATEMENTS_PER_CONNECTION of ours (past it, new SQL runs
 * unnamed), and the SQL -> name map starts over past POSTGRES_STATEMENT_NAMES. When this connection
 * runs DDL, every name so far is retired; each connection deallocates its old statements on its
 * next use.
 */
export const POSTGRES_STATEMENTS_PER_CONNECTION = 256;
const POSTGRES_STATEMENT_NAMES = 2000;

// A named statement fails with one of these once a table it reads changed shape...
const STALE_STATEMENT = new Set(["0A000", "26000", "42703", "42P01"]);
// ...of which these mean only the cached plan is stale (not a missing table or column).
const PLAN_CHANGED = new Set(["0A000", "26000"]);

let statementSequence = 0;
/** pg connection -> { generation, names } - the statements of ours this session has prepared. */
const preparedByConnection = new WeakMap();

function retire(state) {
  state.names.clear();
  state.columns.clear();
  state.generation++;
}

/**
 * The column names of a result: one array per prepared statement, kept, so whatever is worked out
 * from it once (where each field sits, see fromRows()) is reused for every run of the statement.
 */
function columnsOf(state, name, fields) {
  if (name === undefined) return fields.map((field) => field.name);
  let columns = state.columns.get(name);
  if (!columns || columns.length !== fields.length) {
    columns = fields.map((field) => field.name);
    state.columns.set(name, columns);
  }
  return columns;
}

export const postgresDriver = {
  name: "postgres",
  sync: false,

  /** Every pg connection Knex hands out runs one query at a time (see serializeQueries()). */
  prepareConnection(connection) {
    return serializeQueries(connection);
  },

  /** @param {{ kiriPreparedStatements?: boolean }} config */
  createState(config) {
    return {
      named: config.kiriPreparedStatements !== false,
      names: new Map(), // SQL text -> statement name
      columns: new Map(), // statement name -> its result's column names
      generation: 0, // bumped whenever every statement name so far is retired
    };
  },

  forgetStatements(state) {
    retire(state);
  },

  handleError(error, { settings, inTransaction }) {
    if (!settings.named || !STALE_STATEMENT.has(error?.code)) return undefined;
    retire(settings);
    if (!inTransaction) return "retry"; // the statement didn't run: Knex can just run it
    if (PLAN_CHANGED.has(error.code)) {
      throw new SchemaChangedError(
        "A table this transaction reads was changed by another connection (a migration?) after this connection " +
          "prepared a query on it, so Postgres aborted the transaction. Nothing in it was committed: retry the " +
          `whole transaction. (${error.message})`,
        { cause: error }
      );
    }
    return undefined;
  },

  async run(connection, sql, values, { settings, method }) {
    const query = { text: sql, values, rowMode: "array" };
    if (settings.named && sql.length <= CACHEABLE_SQL_LENGTH) {
      let name = settings.names.get(sql);
      if (!name) {
        if (settings.names.size >= POSTGRES_STATEMENT_NAMES) retire(settings);
        settings.names.set(sql, (name = `kiri_${++statementSequence}`));
      }
      let held = preparedByConnection.get(connection);
      if (!held || held.generation !== settings.generation) {
        // Statements prepared under retired names are never used again: free them on the server.
        if (held?.names.size) await connection.query("DEALLOCATE ALL").catch(() => {});
        preparedByConnection.set(connection, (held = { generation: settings.generation, names: new Set() }));
      }
      if (held.names.has(name) || held.names.size < POSTGRES_STATEMENTS_PER_CONNECTION) {
        held.names.add(name);
        query.name = name;
      }
    }
    const result = await connection.query(query);
    if (method === "update" || method === "del") return { count: result.rowCount };
    return { columns: columnsOf(settings, query.name, result.fields), rows: result.rows };
  },
};

const SERIALIZED = Symbol.for("kiri-orm.serializedQueries");

/**
 * Makes a pg connection run one query at a time (since 0.2.0). Model calls inside one transaction
 * share its connection, and `Promise.all([...])` there would otherwise hand pg a query while another
 * is still running - which pg 8 queues with a deprecation warning and pg 9 removes. Each query now
 * starts when the one before it has finished; a lone query starts at once. Streams and cursors
 * (objects with `submit`) and a connection in pipeline mode are passed straight through.
 */
function serializeQueries(connection) {
  if (!connection || connection[SERIALIZED] || typeof connection.query !== "function") return connection;
  const query = connection.query;
  const waiting = [];
  let busy = false;
  const start = (task) => {
    busy = true;
    task();
  };
  const done = () => {
    busy = false;
    const next = waiting.shift();
    if (next) start(next);
  };
  connection.query = function serializedQuery(...args) {
    if (this.pipeline || (args[0] && typeof args[0].submit === "function")) return query.apply(this, args);
    const last = args.length - 1;
    if (typeof args[last] === "function") {
      const callback = args[last];
      const run = () => {
        args[last] = (...result) => {
          done();
          callback(...result);
        };
        try {
          query.apply(connection, args);
        } catch (error) {
          done();
          callback(error);
        }
      };
      if (busy) waiting.push(run);
      else start(run);
      return undefined;
    }
    return new Promise((resolve, reject) => {
      const run = () => {
        let result;
        try {
          result = query.apply(connection, args);
        } catch (error) {
          done();
          reject(error);
          return;
        }
        Promise.resolve(result).then(
          (value) => {
            done();
            resolve(value);
          },
          (error) => {
            done();
            reject(error);
          }
        );
      };
      if (busy) waiting.push(run);
      else start(run);
    });
  };
  Object.defineProperty(connection, SERIALIZED, { value: true });
  return connection;
}
