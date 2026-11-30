export type ModelConstraint = {
    fields: string[];
    columns: string[];
    name: string;
};
export type ModelConstraints = {
    unique: ModelConstraint[];
    index: ModelConstraint[];
};
/** @returns {ModelConstraints} */
export declare function defineConstraints(modelName: any, tableName: any, input: any, fields: any, columns: any): ModelConstraints;
/** Folds constraint declarations from mixins and extension layers into one. */
export declare function mergeConstraintInputs(target: any, input: any): any;
export declare function constraintName(tableName: any, columns: any, kind: any): string;
/** Adds a model's constraints to a Knex table builder (create or alter). */
export declare function addConstraints(table: any, constraints: any, only?: null): void;
/** Adds or drops one stored constraint ({ kind, name, columns }) on a Knex table builder. */
export declare function addConstraint(table: any, { kind, name, columns }: {
    columns: any;
    kind: any;
    name: any;
}): void;
export declare function dropConstraint(table: any, { kind, name, columns }: {
    columns: any;
    kind: any;
    name: any;
}): void;
