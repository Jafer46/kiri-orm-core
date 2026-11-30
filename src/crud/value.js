import { castValue } from "../fields/cast-value.js";
import { toStorage } from "../fields/storage.js";
import { ValidationError } from "./errors.js";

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
export class ValueExpression {
  constructor(kind, amount) {
    this.kind = kind;
    this.amount = amount;
  }
}

export const Value = Object.freeze({
  /** `field = field + amount` (amount defaults to 1). */
  increment: (amount = 1) => new ValueExpression("increment", amount),
  /** `field = field - amount` (amount defaults to 1). */
  decrement: (amount = 1) => new ValueExpression("decrement", amount),
});

const NUMERIC = new Set(["integer", "float", "decimal"]);

/**
 * Splits update data into plain values and database expressions. Returns the plain part, plus a
 * function that turns the expressions into Knex raw SET values for a given connection.
 */
export function splitValueExpressions(model, data, fieldTypeRegistry) {
  const plain = {};
  const expressions = [];
  const errors = {};
  for (const [fieldName, value] of Object.entries(data)) {
    if (!(value instanceof ValueExpression)) {
      plain[fieldName] = value;
      continue;
    }
    const field = model.fields[fieldName];
    if (!field) {
      errors[fieldName] = [`unknown field "${fieldName}" on model "${model.name}"`];
      continue;
    }
    if (!NUMERIC.has(field.type)) {
      errors[fieldName] = [`Value.${value.kind}() needs an integer, float or decimal field; "${fieldName}" is ${field.type}`];
      continue;
    }
    let amount;
    try {
      amount = castValue(field, value.amount, fieldTypeRegistry);
      const typeErrors = field.type === "decimal" ? [] : fieldTypeRegistry.get(field.type).validate({ type: field.type }, amount);
      if (typeErrors.length) throw new Error(typeErrors.join("; "));
    } catch (error) {
      errors[fieldName] = [`Value.${value.kind}(): ${error.message}`];
      continue;
    }
    expressions.push({ column: model.columns[fieldName], operator: value.kind === "increment" ? "+" : "-", amount: toStorage(field, amount, fieldTypeRegistry) });
  }
  if (Object.keys(errors).length > 0) throw new ValidationError(model.name, errors);
  const toSet = (db) => Object.fromEntries(expressions.map((e) => [e.column, db.raw(`?? ${e.operator} ?`, [e.column, e.amount])]));
  return { plain, hasExpressions: expressions.length > 0, toSet, expressions };
}
