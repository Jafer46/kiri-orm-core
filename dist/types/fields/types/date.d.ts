export declare const dateType: {
    name: string;
    /**
     * A stored Postgres `date` arrives as a Date the pg driver built at LOCAL midnight of that day,
     * so it is read back with local getters - unlike a Date passed in, which means its UTC day.
     */
    fromStorage(field: any, value: any, dialect: any): any;
    validate(field: any, value: any): string[];
    cast(field: any, value: any): string;
};
