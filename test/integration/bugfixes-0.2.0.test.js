import { describe, it, expect } from "vitest";
import pg from "pg";
import {
  connect,
  createModel,
  syncModels,
  transaction,
  withIdentityMap,
  afterCommit,
  createConnection,
  closeConnection,
  OutOfRangeError,
  SchemaChangedError,
  ValidationError,
  DomainValidationError,
} from "../../src/index.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { SaveDeletedError } from "../../src/global/errors.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { KNEX_ONLY } from "../helpers/query-path.js";

/**
 * Bugs found in 0.2.0 before it was published, one describe block per bug (numbered as in the
 * roadmap). Every test failed before its fix. Filters are checked on both query paths: the direct
 * SQL path (default) and Knex (`fastPath: false`).
 */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};

/** A second connection to the same database with the direct path switched off (SQLite: a new :memory:). */
function knexOnly(db) {
  return db.client.config.client === "pg"
    ? createConnection({ dialect: "postgres", connectionString: db.client.config.connection, fastPath: false })
    : createConnection({ dialect: "sqlite", filename: ":memory:", fastPath: false });
}

/** Runs `fn(label)` once per query path, each with a fresh global state and its own models. */
async function onBothPaths(db, fn) {
  const other = knexOnly(db);
  try {
    for (const [label, conn] of [["direct", db], ["knex", other]]) {
      useGlobal(conn);
      if (db.client.config.client === "pg") await conn.raw("drop table if exists item cascade");
      await fn(label);
    }
  } finally {
    await closeConnection(other);
  }
}

describe.each(eachIsolatedDialect())("0.2.0 bug fixes - $name", ({ name: dialect, run }) => {
  const accountModel = (hooks) =>
    createModel("account", {
      fields: { id: { type: "integer" }, owner: { type: "char", maxLength: 20 }, balance: { type: "integer" } },
      ...(hooks ? { hooks } : {}),
    });

  describe("#1 afterCommit(fn), as documented", () => {
    it("inside transaction() it waits for the commit, keeps order, and is dropped on rollback", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        const sent = [];
        await transaction(async () => {
          await Account.create({ owner: "ann", balance: 1 });
          afterCommit(() => sent.push("first"));
          afterCommit(async () => sent.push("second"));
          expect(sent).toEqual([]);
        });
        expect(sent).toEqual(["first", "second"]);

        await transaction(async () => {
          afterCommit(() => sent.push("rolled back"));
          throw new Error("undo");
        }).catch(() => {});
        expect(sent).toEqual(["first", "second"]);
      }));

    it("a savepoint that rolls back drops only the callbacks queued inside it", () =>
      run(async (db) => {
        useGlobal(db);
        accountModel();
        await syncModels();
        const sent = [];
        await transaction(async () => {
          afterCommit(() => sent.push("outer"));
          await transaction(async () => {
            afterCommit(() => sent.push("inner"));
            throw new Error("inner fails");
          }).catch(() => {});
        });
        expect(sent).toEqual(["outer"]);
      }));

    it("outside a transaction it runs right away and returns the callback's result", () =>
      run(async (db) => {
        useGlobal(db);
        const sent = [];
        const result = afterCommit(() => {
          sent.push("now");
          return 42;
        });
        expect(sent).toEqual(["now"]);
        await expect(result).resolves.toBe(42);
      }));

    it("a queued callback's error reaches the transaction() caller; the data stays committed", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        await expect(
          transaction(async () => {
            await Account.create({ owner: "ann", balance: 1 });
            afterCommit(() => {
              throw new Error("email service down");
            });
          })
        ).rejects.toThrow("email service down");
        expect(await Account.count()).toBe(1);
      }));

    it("the 0.2.0 internal form afterCommit(trx, fn) still works", () =>
      run(async (db) => {
        useGlobal(db);
        const sent = [];
        await transaction(async (trx) => {
          await afterCommit(trx, () => sent.push("legacy"));
          expect(sent).toEqual([]);
        });
        expect(sent).toEqual(["legacy"]);
      }));
  });

  describe("#2 a save() whose transaction rolls back", () => {
    for (const withHooks of [false, true]) {
      const hooks = withHooks ? { beforeSave: () => {} } : undefined;
      const label = withHooks ? "with hooks" : "without hooks";

      it(`puts the document back to what the database holds, so a retry doesn't apply a change twice (${label})`, () =>
        run(async (db) => {
          useGlobal(db);
          const Account = accountModel(hooks);
          await syncModels();
          const account = await Account.create({ owner: "ann", balance: 10 });
          const withdraw = () =>
            transaction(async () => {
              account.balance -= 3;
              await account.save();
              throw new Error("network blip");
            });
          await withdraw().catch(() => {});
          expect(account.balance).toBe(10);

          account.balance -= 3;
          await account.save();
          expect((await Account.findOne({ id: account.id })).balance).toBe(7);
        }));

      it(`keeps an edit made after the save, as unsaved (${label})`, () =>
        run(async (db) => {
          useGlobal(db);
          const Account = accountModel(hooks);
          await syncModels();
          const account = await Account.create({ owner: "ann", balance: 10 });
          await transaction(async () => {
            account.balance = 20;
            await account.save();
            account.balance = 30; // not saved
            throw new Error("undo");
          }).catch(() => {});
          expect(account.balance).toBe(30);
          await account.save(); // still dirty: written
          expect((await Account.findOne({ id: account.id })).balance).toBe(30);
        }));
    }

    it("a savepoint rollback undoes only the saves made inside it", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        const account = await Account.create({ owner: "ann", balance: 10 });
        await transaction(async () => {
          account.owner = "amy";
          await account.save();
          await transaction(async () => {
            account.balance = 99;
            await account.save();
            throw new Error("inner fails");
          }).catch(() => {});
        });
        expect([account.owner, account.balance]).toEqual(["amy", 10]);
        const stored = await Account.findOne({ id: account.id });
        expect([stored.owner, stored.balance]).toEqual(["amy", 10]);
      }));

    it("withIdentityMap() hands back the database's values after the rollback", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        await Account.create({ owner: "ann", balance: 2 });
        await withIdentityMap(async () => {
          const a = await Account.findOne({ owner: "ann" });
          await transaction(async () => {
            a.balance = 99;
            await a.save();
            throw new Error("undo");
          }).catch(() => {});
          const b = await Account.findOne({ owner: "ann" });
          expect(b).toBe(a);
          expect(b.balance).toBe(2);
        });
      }));

    it("a document created in a rolled-back transaction says so on save()", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        let ghost;
        await transaction(async () => {
          ghost = await Account.create({ owner: "ghost", balance: 1 });
          throw new Error("undo");
        }).catch(() => {});
        ghost.balance = 2;
        const error = await ghost.save().catch((e) => e);
        expect(error).toBeInstanceOf(SaveDeletedError);
        expect(error.message).toMatch(/rolled back/);
      }));
  });

  describe("#3 Postgres prepared statements stay bounded", () => {
    it("`in` lists of any length share one statement, and lists past 65,535 values work", () =>
      run(async (db) => {
        if (dialect !== "postgres") return;
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        await Account.createMany([{ owner: "a" }, { owner: "b" }, { owner: null }]);
        await transaction(async (trx) => {
          for (let k = 1; k <= 60; k++) await Account.find([["id", "in", Array.from({ length: k }, (_, i) => i + 1)]]);
          const { rows } = await trx.raw("select count(*)::int as c from pg_prepared_statements where name like 'kiri%'");
          expect(rows[0].c).toBeLessThanOrEqual(2);
        });
        const owners = async (domain) => (await Account.find(domain, { orderBy: "id" })).map((a) => a.owner);
        expect(await owners([["owner", "in", ["a", null]]])).toEqual(["a"]);
        expect(await owners([["owner", "not in", ["a"]]])).toEqual(["b"]);
        expect(await owners([["owner", "in", []]])).toEqual([]);
        const many = Array.from({ length: 70_000 }, (_, i) => i + 1);
        expect(await Account.count([["id", "in", many]])).toBe(3);
        expect((await Account.find([["id", "in", many]])).length).toBe(3);
      }));

    it("each pooled connection holds at most a fixed number of statements", () =>
      run(async (db) => {
        if (dialect !== "postgres") return;
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        await transaction(async (trx) => {
          // 300 different short statements: four conditions, each with one of six operators.
          const ops = ["=", "!=", ">", ">=", "<", "<="];
          for (let k = 0; k < 300; k++) {
            const digit = (i) => ops[Math.floor(k / 6 ** i) % 6];
            await Account.find([["balance", digit(0), 1], ["owner", digit(1), "a"], ["id", digit(2), 1], ["balance", digit(3), 2]]);
          }
          const { rows } = await trx.raw("select count(*)::int as c from pg_prepared_statements where name like 'kiri%'");
          expect(rows[0].c).toBeLessThanOrEqual(256);
        });
      }));
  });

  describe("#4 like and ilike patterns mean the same on both databases", () => {
    it("a backslash escapes the next character; a pattern can't end with a lone one", () =>
      run(async (db) => {
        await onBothPaths(db, async (path) => {
          const Item = createModel("item", { fields: { id: { type: "integer" }, name: { type: "char" } } });
          await syncModels();
          await Item.createMany(["100%", "1000", "a_b", "axb", "C:\\temp", "Ctemp"].map((name) => ({ name })));
          const names = async (op, pattern) => (await Item.find([["name", op, pattern]], { orderBy: "id" })).map((r) => r.name);
          expect(await names("like", "100\\%"), path).toEqual(["100%"]);
          expect(await names("like", "a\\_b"), path).toEqual(["a_b"]);
          expect(await names("like", "a_b"), path).toEqual(["a_b", "axb"]);
          expect(await names("like", "C:\\\\temp"), path).toEqual(["C:\\temp"]);
          expect(await names("like", "C:\\t%"), path).toEqual([]);
          expect(await names("like", "C\\temp"), path).toEqual(["Ctemp"]);
          expect(await names("ilike", "c:\\\\TEMP"), path).toEqual(["C:\\temp"]);
          expect(await names("ilike", "100\\%"), path).toEqual(["100%"]);
          await expect(Item.find([["name", "like", "abc\\"]])).rejects.toBeInstanceOf(DomainValidationError);
        });
      }));
  });

  describe("#5 equality filters on json fields", () => {
    it("match objects, arrays, strings and numbers, with `=`, `!=`, `in` and plain-object filters", () =>
      run(async (db) => {
        await onBothPaths(db, async (path) => {
          const Item = createModel("item", { fields: { id: { type: "integer" }, name: { type: "char" }, meta: { type: "json" } } });
          await syncModels();
          await Item.createMany([
            { name: "object", meta: { a: 1, b: 2 } },
            { name: "string", meta: "str" },
            { name: "array", meta: [1, 2] },
            { name: "number", meta: 5 },
            { name: "null", meta: null },
          ]);
          const names = async (filter) => (await Item.find(filter, { orderBy: "id" })).map((r) => r.name);
          expect(await names({ meta: { a: 1, b: 2 } }), path).toEqual(["object"]);
          expect(await names([["meta", "=", "str"]]), path).toEqual(["string"]);
          expect(await names({ meta: [1, 2] }), path).toEqual(["array"]);
          expect(await names([["meta", "=", 5]]), path).toEqual(["number"]);
          expect(await names([["meta", "in", ["str", 5]]]), path).toEqual(["string", "number"]);
          expect(await names([["meta", "!=", "str"]]), path).toEqual(["object", "array", "number"]);
          expect(await Item.count({ meta: "str" }), path).toBe(1);
        });
      }));
  });

  describe("#6 decimal filters compare exactly", () => {
    it("a value with more places than the field's scale is not rounded first", () =>
      run(async (db) => {
        await onBothPaths(db, async (path) => {
          const Item = createModel("item", { fields: { id: { type: "integer" }, price: { type: "decimal", precision: 10, scale: 2 } } });
          await syncModels();
          await Item.createMany([{ price: "-1.00" }, { price: "2.00" }, { price: "2.01" }]);
          const prices = async (filter) => (await Item.find(filter, { orderBy: "id" })).map((r) => r.price);
          expect(await prices([["price", "<", 2.001]]), path).toEqual(["-1.00", "2.00"]);
          expect(await prices([["price", "<=", 2.009]]), path).toEqual(["-1.00", "2.00"]);
          expect(await prices([["price", ">", 2.004]]), path).toEqual(["2.01"]);
          expect(await prices([["price", ">=", "2.001"]]), path).toEqual(["2.01"]);
          expect(await prices([["price", ">", "2.005"]]), path).toEqual(["2.01"]);
          expect(await prices([["price", "<", "-0.995"]]), path).toEqual(["-1.00"]);
          expect(await prices([["price", ">", "-1.001"]]), path).toEqual(["-1.00", "2.00", "2.01"]);
          expect(await prices([["price", "=", 2.001]]), path).toEqual([]);
          expect(await prices({ price: "2.005" }), path).toEqual([]);
          expect(await prices([["price", "!=", "2.005"]]), path).toEqual(["-1.00", "2.00", "2.01"]);
          expect(await prices([["price", "in", ["2.00", "2.005"]]]), path).toEqual(["2.00"]);
          expect(await prices([["price", "not in", ["2.005"]]]), path).toEqual(["-1.00", "2.00", "2.01"]);
          expect(await prices([["price", "=", 2]]), path).toEqual(["2.00"]);
          expect(await prices([["price", ">", 1e-7]]), path).toEqual(["2.00", "2.01"]);
        });
      }));
  });

  describe("#7 parallel queries inside one transaction", () => {
    it("never send a query while the Postgres connection is still busy with another", () =>
      run(async (db) => {
        if (dialect !== "postgres") return;
        const original = pg.Client.prototype.query;
        let overlapping = 0;
        pg.Client.prototype.query = function (...args) {
          if (this._queryQueue?.length > 0 || this._activeQuery) overlapping++;
          return original.apply(this, args);
        };
        try {
          useGlobal(db);
          const Account = accountModel();
          await syncModels();
          await transaction(async () => {
            await Promise.all(Array.from({ length: 10 }, (_, i) => Account.create({ owner: `p${i}`, balance: i })));
            await Promise.all([Account.find({}), Account.count(), Account.find({ balance: 1 })]);
          });
          expect(await Account.count()).toBe(10);
          expect(overlapping).toBe(0);
        } finally {
          pg.Client.prototype.query = original;
        }
      }));
  });

  describe("#8 integers out of range", () => {
    it("Postgres' range error is a kiri error; integers past 2^53 are refused before any SQL", () =>
      run(async (db) => {
        useGlobal(db);
        const Account = accountModel();
        await syncModels();
        await expect(Account.create({ owner: "big", balance: 2 ** 53 })).rejects.toBeInstanceOf(ValidationError);
        if (dialect === "postgres") {
          const error = await Account.create({ owner: "big", balance: 3e9 }).catch((e) => e);
          expect(error).toBeInstanceOf(OutOfRangeError);
          expect(error.model).toBe("account");
          expect(error.code).toBe("22003");
        } else {
          expect((await Account.create({ owner: "big", balance: 3e9 })).balance).toBe(3e9);
        }
      }));
  });

  describe("#11 a schema change made elsewhere during a transaction", () => {
    it.skipIf(KNEX_ONLY)("surfaces as SchemaChangedError, which says to retry", () =>
      run(async (db, { openAnother }) => {
        if (dialect !== "postgres") return;
        const single = createConnection({ dialect: "postgres", connectionString: db.client.config.connection, pool: { min: 1, max: 1 } });
        try {
          useGlobal(single);
          const Account = accountModel();
          await syncModels();
          await Account.create({ owner: "ann", balance: 1 });
          await Account.find({ owner: "ann" }); // prepared on the only pooled connection
          await openAnother().raw('alter table "account" alter column "balance" type bigint');
          const error = await transaction(() => Account.find({ owner: "ann" })).catch((e) => e);
          expect(error).toBeInstanceOf(SchemaChangedError);
          expect(error.message).toMatch(/retry/i);
          expect((await Account.find({ owner: "ann" })).length).toBe(1); // outside a transaction it recovers
        } finally {
          await closeConnection(single);
        }
      }));
  });
});
