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
export declare const POSTGRES_STATEMENTS_PER_CONNECTION = 256;
export declare const postgresDriver: {
    name: string;
    sync: boolean;
    /** Every pg connection Knex hands out runs one query at a time (see serializeQueries()). */
    prepareConnection(connection: any): any;
    /** @param {{ kiriPreparedStatements?: boolean }} config */
    createState(config: {
        kiriPreparedStatements?: boolean;
    }): {
        named: boolean;
        names: Map<any, any>;
        columns: Map<any, any>;
        generation: number;
    };
    forgetStatements(state: any): void;
    handleError(error: any, { settings, inTransaction }: {
        inTransaction: any;
        settings: any;
    }): "retry" | undefined;
    run(connection: any, sql: any, values: any, { settings, method }: {
        method: any;
        settings: any;
    }): Promise<{
        count: any;
        columns?: undefined;
        rows?: undefined;
    } | {
        count?: undefined;
        columns: any;
        rows: any;
    }>;
};
