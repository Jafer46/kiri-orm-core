import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels, transaction } from "../../src/global/index.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { createClient } from "../../src/client/create-client.js";
import { SaveDeletedError } from "../../src/global/errors.js";
import { ValidationError } from "../../src/crud/errors.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/**
 * 0.2.0: transactions follow the code that runs in them, and hooks run inside the write's
 * transaction with one context argument. Global API first; both databases.
 */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};
const count = async (db, table) => Number((await db(table).count("* as c"))[0].c);

describe.each(eachIsolatedDialect())("0.2.0 transactions and hooks - $name", ({ name: dialect, run }) => {
  const models = (hooks = {}) => {
    const Account = createModel("account", { fields: { id: { type: "integer" }, owner: { type: "char", maxLength: 10 }, balance: { type: "integer" } }, hooks });
    const Audit = createModel("audit", { fields: { id: { type: "integer" }, message: { type: "char" } } });
    return { Account, Audit };
  };

  describe("ambient transactions", () => {
    it("model calls inside transaction(fn) join it without { trx }, including from helpers; a throw undoes all of them", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account, Audit } = models();
        await syncModels();
        const logIt = (message) => Audit.create({ message }); // a helper elsewhere, no trx in sight

        const error = await transaction(async () => {
          const a = await Account.create({ owner: "ann", balance: 10 });
          a.balance = 20;
          await a.save();
          await logIt("moved");
          expect(await Account.count()).toBe(1); // sees its own uncommitted row
          throw new Error("undo");
        }).catch((e) => e);
        expect(error.message).toBe("undo");
        expect([await count(db, "account"), await count(db, "audit")]).toEqual([0, 0]);
      }));

    it("a nested transaction() is a savepoint: its failure undoes only its own work", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account, Audit } = models();
        await syncModels();
        await transaction(async () => {
          await Account.create({ owner: "kept", balance: 1 });
          await transaction(async () => {
            await Audit.create({ message: "inner" });
            throw new Error("inner fails");
          }).catch(() => {});
          await Audit.create({ message: "outer" });
        });
        expect((await Audit.find()).map((a) => a.message)).toEqual(["outer"]);
        expect(await Account.count()).toBe(1);
      }));

    it("a raw Knex transaction is joined too", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account } = models();
        await syncModels();
        await db
          .transaction(async () => {
            await Account.create({ owner: "raw", balance: 1 });
            throw new Error("rollback");
          })
          .catch(() => {});
        expect(await Account.count()).toBe(0);
      }));

    it.runIf(dialect === "postgres")("two concurrent transactions stay separate", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account } = models();
        await syncModels();
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        const first = transaction(async () => {
          await Account.create({ owner: "first", balance: 1 });
          await gate;
          throw new Error("first rolls back");
        }).catch(() => "rolled back");
        const second = transaction(async () => {
          await Account.create({ owner: "second", balance: 1 });
          return Account.count(); // its own row only
        });
        expect(await second).toBe(1);
        release();
        expect(await first).toBe("rolled back");
        expect((await Account.find()).map((a) => a.owner)).toEqual(["second"]);
      }));
  });

  describe("hooks run inside the write, with one context argument", () => {
    it("every hook gets (record, { event, isNew, trx, changes, original, model })", () =>
      run(async (db) => {
        useGlobal(db);
        const seen = [];
        const record = (name) => (rec, ctx) =>
          seen.push([name, ctx.event, ctx.isNew, ctx.trx ? "trx" : null, ctx.changes && Object.keys(ctx.changes).sort().join(","), ctx.original?.owner ?? null, ctx.model]);
        const { Account } = models({
          beforeCreate: record("beforeCreate"),
          afterCreate: record("afterCreate"),
          beforeUpdate: record("beforeUpdate"),
          afterSave: record("afterSave"),
          beforeDelete: record("beforeDelete"),
          afterDelete: record("afterDelete"),
        });
        await syncModels();
        const a = await Account.create({ owner: "ann", balance: 1 });
        a.owner = "bob";
        await a.save();
        await a.delete();
        expect(seen).toEqual([
          ["beforeCreate", "create", true, "trx", "balance,owner", null, "account"],
          ["afterCreate", "create", true, "trx", "balance,id,owner", null, "account"],
          ["afterSave", "create", true, "trx", "balance,id,owner", null, "account"],
          ["beforeUpdate", "update", false, "trx", "owner", "ann", "account"],
          ["afterSave", "update", false, "trx", "owner", "ann", "account"],
          ["beforeDelete", "delete", false, "trx", null, "bob", "account"],
          ["afterDelete", "delete", false, "trx", null, "bob", "account"],
        ]);
      }));

    it("an after-hook that throws undoes the write (create, save, delete)", () =>
      run(async (db) => {
        useGlobal(db);
        let fail = null;
        const boom = (event) => () => {
          if (fail === event) throw new Error(`after ${event} failed`);
        };
        const { Account } = models({ afterCreate: boom("create"), afterUpdate: boom("update"), afterDelete: boom("delete") });
        await syncModels();

        fail = "create";
        await expect(Account.create({ owner: "x", balance: 1 })).rejects.toThrow("after create failed");
        expect(await Account.count()).toBe(0);

        fail = null;
        const a = await Account.create({ owner: "ann", balance: 1 });
        fail = "update";
        a.balance = 99;
        await expect(a.save()).rejects.toThrow("after update failed");
        expect(a.balance).toBe(1); // the document is put back too
        expect((await Account.findOne({ id: a.id })).balance).toBe(1);

        fail = "delete";
        await expect(a.delete()).rejects.toThrow("after delete failed");
        expect(await Account.count()).toBe(1);
      }));

    it("a before-hook's own writes are undone when the save fails (0.1.x left them behind)", () =>
      run(async (db) => {
        useGlobal(db);
        let Audit;
        const defined = models({ beforeUpdate: async () => void (await Audit.create({ message: "changing" })) });
        const { Account } = defined;
        Audit = defined.Audit;
        await syncModels();
        const a = await Account.create({ owner: "ann", balance: 1 });
        a.owner = "much too long for ten";
        await expect(a.save()).rejects.toBeInstanceOf(ValidationError);
        expect(await Audit.count()).toBe(0);
      }));

    it("a before-hook may set fields on the document or add to ctx.changes; both are written", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account } = models({
          beforeUpdate: (account, ctx) => {
            account.owner = account.owner.toUpperCase();
            ctx.changes.balance = 500;
          },
        });
        await syncModels();
        const a = await Account.create({ owner: "ann", balance: 1 });
        a.owner = "bob";
        await a.save();
        expect([a.owner, a.balance]).toEqual(["BOB", 500]);
        const stored = await Account.findOne({ id: a.id });
        expect([stored.owner, stored.balance]).toEqual(["BOB", 500]);
      }));
  });

  describe("afterCommit", () => {
    it("runs once the outermost transaction commits, in order; never after a rollback", () =>
      run(async (db) => {
        useGlobal(db);
        const sent = [];
        // The document is as it stands at commit time; ctx.changes is what that write changed.
        const { Account } = models({ afterCommit: (account, ctx) => sent.push(`${ctx.event}:${ctx.changes.owner}`) });
        await syncModels();

        await transaction(async () => {
          const a = await Account.create({ owner: "ann", balance: 1 });
          a.owner = "amy";
          await a.save();
          expect(sent).toEqual([]); // not before the commit
        });
        expect(sent).toEqual(["create:ann", "update:amy"]);

        await transaction(async () => {
          await Account.create({ owner: "zed", balance: 1 });
          throw new Error("rollback");
        }).catch(() => {});
        expect(sent).toEqual(["create:ann", "update:amy"]);
      }));

    it("a savepoint that rolls back drops only its own callbacks", () =>
      run(async (db) => {
        useGlobal(db);
        const sent = [];
        const { Account } = models({ afterCommit: (account) => sent.push(account.owner) });
        await syncModels();
        await transaction(async () => {
          await Account.create({ owner: "outer", balance: 1 });
          await transaction(async () => {
            await Account.create({ owner: "inner", balance: 1 });
            throw new Error("inner rolls back");
          }).catch(() => {});
        });
        expect(sent).toEqual(["outer"]);
      }));

    it("outside a transaction it runs right after the write; its error reaches the caller, the data stays", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account } = models({
          afterCommit: (account) => {
            if (account.owner === "bad") throw new Error("email service down");
          },
        });
        await syncModels();
        await expect(Account.create({ owner: "bad", balance: 1 })).rejects.toThrow("email service down");
        expect(await Account.count()).toBe(1); // committed; only the side effect failed

        await expect(transaction(() => Account.create({ owner: "bad", balance: 2 }))).rejects.toThrow("email service down");
        expect(await Account.count()).toBe(2);
      }));
  });

  describe("UnitOfWork and the Client API follow the same rules", () => {
    it("client.transaction(): hooks get the context, a nested model call joins, after-hooks can undo", () =>
      run(async (db) => {
        if (dialect !== "sqlite") return; // createClient builds its own connection; covered on SQLite
        const seen = [];
        const client = createClient(
          { dialect: "sqlite", filename: ":memory:" },
          {
            models: [{ name: "account", fields: { id: { type: "integer" }, owner: { type: "char" } } }],
            registerHooks: (hooks) => {
              hooks.on("account", "beforeCreate", (data, ctx) => seen.push([ctx.event, Boolean(ctx.trx)]));
              hooks.on("account", "afterCreate", (rec) => {
                if (rec.owner === "boom") throw new Error("after failed");
              });
            },
          }
        );
        await client.sync();
        await client.transaction(async (tx) => tx.models.account.create({ owner: "ann" }));
        await expect(client.models.account.create({ owner: "boom" })).rejects.toThrow("after failed");
        expect(await client.models.account.count()).toBe(1);
        expect(seen).toEqual([["create", true], ["create", true]]);
        await client.close();
      }));

    it("UnitOfWork save() of a row deleted meanwhile throws SaveDeletedError (0.1.x: silent success)", () =>
      run(async (db) => {
        useGlobal(db);
        const { Account } = models();
        await syncModels();
        const a = await Account.create({ owner: "ann", balance: 1 });
        await Account.deleteMany({ id: a.id });
        a.balance = 2;
        await expect(a.save()).rejects.toBeInstanceOf(SaveDeletedError);
      }));
  });
});
