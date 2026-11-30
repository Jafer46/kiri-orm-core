/**
 * Values computed by the database at write time (since 0.2.0), for updates that must not lose
 * concurrent changes:
 *
 *   await Post.updateMany({ id }, { views: Value.increment(1) });          // views = views + 1
 *   await Account.updateMany({ id }, { balance: Value.decrement("12.50") }); // a decimal field
 *
 * Reading a value, changing it in JavaScript and saving it back loses an update when two requests
 * do it at once: both read 10, both write 11. `Value.increment` sends `SET views = views + 1`, so
 * the database applies each change to whatever the row holds at that moment.
 *
 * Works on integer, float and decimal fields, in updateMany() (and inside transactions); the
 * amount is validated as a value of the field (a decimal amount keeps its exactness).
 */
export declare class ValueExpression {
    kind: any;
    amount: any;
    constructor(kind: any, amount: any);
}
export declare const Value: Readonly<{
    /** `field = field + amount` (amount defaults to 1). */
    increment: (amount?: number) => ValueExpression;
    /** `field = field - amount` (amount defaults to 1). */
    decrement: (amount?: number) => ValueExpression;
}>;
/**
 * Splits update data into plain values and database expressions. Returns the plain part, plus a
 * function that turns the expressions into Knex raw SET values for a given connection.
 */
export declare function splitValueExpressions(model: any, data: any, fieldTypeRegistry: any): {
    plain: {};
    hasExpressions: boolean;
    toSet: (db: any) => any;
    expressions: {
        column: any;
        operator: string;
        amount: any;
    }[];
};
