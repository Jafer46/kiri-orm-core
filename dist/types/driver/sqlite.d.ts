export declare const sqliteDriver: {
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
};
