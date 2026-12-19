/** @param {"sqlite" | "postgres"} dialect */
export declare function driverFor(dialect: "sqlite" | "postgres"): {
    name: string;
    sync: boolean;
    createState(): {};
    forgetStatements(): void;
    handleError(): undefined;
    run(connection: any, sql: any, values: any, context: any): {
        columns: any;
        rows: any;
        count?: undefined;
    } | {
        columns?: undefined;
        rows?: undefined;
        count: any;
    };
} | {
    name: string;
    sync: boolean;
    prepareConnection(connection: any): any;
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
        columns?: undefined;
        rows?: undefined;
        count: any;
    } | {
        count?: undefined;
        columns: any;
        rows: any;
    }>;
};
