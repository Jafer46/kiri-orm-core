import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { captureQueries } from "../helpers/sql-capture.js";
import { makeApi } from "../helpers/select-fixture.js";
import { ValidationError } from "../../src/crud/errors.js";
import { StaleDocumentError, SaveDeletedError } from "../../src/global/errors.js";
import { connect, createModel, defineMixin, extendModel, syncModels, transaction, __resetGlobalStateForTests } from "../../src/global/index.js";

/** 0.4.0 stage 3: `validate` rules (returning messages), timestamps, `onUpdate`, optimistic locking. */

const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  ["client", "global"].map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, run: dialect.run }))
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EVENT = {
  name: "event",
  timestamps: true,
  version: true,
  fields: {
    id: { type: "integer", required: true },
    code: { type: "char", unique: true },
    title: { type: "char", required: true, maxLength: 40, validate: (v) => (v.trim().length >= 3 ? [] : ["is too short"]) },
    email: { type: "char", validate: (v) => [...(v.includes("@") ? [] : ["must contain @"]), ...(v === v.toLowerCase() ? [] : ["must be lower case"])] },
    start: { type: "integer" },
    end: { type: "integer" },
  },
  validate: async (record, ctx) => {
    await sleep(0); // rules may be async
    const errors = {};
    if (record.end != null && record.start != null && record.end < record.start) errors.end = ["must be after start"];
    if (ctx.isNew === false && record.code === "locked") errors._ = ["locked events can't change"];
    return errors;
  },
};

describe.each(MATRIX)("validate, timestamps, version - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, [EVENT]);
      return fn({ event: api.handle("event"), db });
    });

  describe("field rules return their messages", () => {
    it("join the built-in checks in one ValidationError, every field at once", () =>
      setup(async ({ event }) => {
        const error = await event.create({ title: "x", email: "A" }).catch((e) => e);
        expect(error).toBeInstanceOf(ValidationError);
        expect(error.fieldErrors).toEqual({ title: ["is too short"], email: ["must contain @", "must be lower case"] });
        // the built-in check runs first; a rule only sees values that passed it
        const tooLong = await event.create({ title: "y".repeat(41) }).catch((e) => e);
        expect(tooLong.fieldErrors.title).toHaveLength(1);
        expect(tooLong.fieldErrors.title[0]).not.toBe("is too short");
        // an empty value is `required`'s business, not the rule's
        expect((await event.create({ title: "fine", email: null })).email).toBeNull();
      }));

    it("run on every write: save, update(id), updateMany, upsert", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Valid" });
        doc.title = "no";
        await expect(doc.save()).rejects.toThrow(/is too short/);
        expect(doc.title).toBe("Valid");
        await expect(event.update(doc.id, { title: "no" })).rejects.toThrow(/is too short/);
        await expect(event.updateMany({ id: doc.id }, { email: "BAD" })).rejects.toThrow(/must contain @/);
        await expect(event.upsert({ code: "u", title: "no" }, { conflict: ["code"] })).rejects.toThrow(/is too short/);
        expect((await event.findById(doc.id)).title).toBe("Valid");
      }));
  });

  describe("model rules return messages per field", () => {
    it("refuse a create, a save, update(id) and an upsert; see ctx", () =>
      setup(async ({ event }) => {
        await expect(event.create({ title: "Talk", start: 5, end: 1 })).rejects.toThrow(/end: must be after start/);
        const doc = await event.create({ title: "Talk", code: "locked", start: 1, end: 5 }); // isNew: allowed
        doc.title = "Changed";
        const error = await doc.save().catch((e) => e);
        expect(error.fieldErrors).toEqual({ _: ["locked events can't change"] });
        expect(doc.title).toBe("Talk");
        const other = await event.create({ title: "Other", start: 1, end: 5 });
        await expect(event.update(other.id, { end: 0 })).rejects.toThrow(/must be after start/);
        await expect(event.upsert({ code: "x", title: "Upsert", start: 9, end: 1 }, { conflict: ["code"] })).rejects.toThrow(/must be after start/);
      }));

    it("label createMany's rows, and only run once a row's fields are valid", () =>
      setup(async ({ event }) => {
        const error = await event
          .createMany([
            { title: "Good", start: 1, end: 2 },
            { title: "Bad range", start: 3, end: 1 },
            { title: "no", start: 3, end: 1 },
          ])
          .catch((e) => e);
        expect(error.fieldErrors).toEqual({ "[1].end": ["must be after start"], "[2].title": ["is too short"] });
        expect(await event.count()).toBe(0);
      }));

    it("are skipped by updateMany, like hooks: it changes rows it never loads", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Bulk", start: 1, end: 5 });
        expect(await event.updateMany({ id: doc.id }, { end: 0 })).toBe(1);
        expect((await event.findById(doc.id)).end).toBe(0);
      }));
  });

  describe("timestamps", () => {
    it("createdAt on create (a given value is kept); updatedAt on every write that changes the row", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Times" });
        expect(doc.createdAt).toBeInstanceOf(Date);
        expect(doc.updatedAt.getTime()).toBe(doc.createdAt.getTime());
        const created = doc.createdAt.getTime();

        await sleep(5);
        doc.title = "Times 2";
        await doc.save();
        expect(doc.updatedAt.getTime()).toBeGreaterThan(created);
        expect(doc.createdAt.getTime()).toBe(created);
        const stored = await event.findById(doc.id);
        expect(stored.updatedAt.getTime()).toBe(doc.updatedAt.getTime()); // the document holds what was written

        const saved = doc.updatedAt.getTime();
        await sleep(5);
        await doc.save(); // nothing changed: nothing written
        expect(doc.updatedAt.getTime()).toBe(saved);

        await sleep(5);
        await event.updateMany({ id: doc.id }, { title: "Times 3" });
        expect((await event.findById(doc.id)).updatedAt.getTime()).toBeGreaterThan(saved);

        const imported = await event.create({ title: "Old", createdAt: new Date("2020-01-01T00:00:00Z") });
        expect(imported.createdAt.toISOString()).toBe("2020-01-01T00:00:00.000Z");
      }));

    it("an upsert that updates keeps createdAt and moves updatedAt", () =>
      setup(async ({ event }) => {
        const first = await event.upsert({ code: "k", title: "First" }, { conflict: ["code"] });
        await sleep(5);
        const second = await event.upsert({ code: "k", title: "Second" }, { conflict: ["code"] });
        expect(second.title).toBe("Second");
        expect(second.createdAt.getTime()).toBe(first.createdAt.getTime());
        expect(second.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
      }));
  });

  describe("version (optimistic locking)", () => {
    it("starts at 1 and adds 1 in the same UPDATE that checks it", () =>
      setup(async ({ event, db }) => {
        const doc = await event.create({ title: "Locked" });
        expect(doc.version).toBe(1);
        doc.title = "Locked 2";
        const { queries } = await captureQueries(db, () => doc.save());
        const updates = queries.filter((q) => /^\s*update/i.test(q.sql));
        expect(updates).toHaveLength(1);
        expect(updates[0].sql).toMatch(/version/i);
        expect(doc.version).toBe(2);
        expect((await event.findById(doc.id)).version).toBe(2);
      }));

    it("a stale save or delete writes nothing and throws StaleDocumentError", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Shared" });
        const mine = await event.findById(doc.id);
        const theirs = await event.findById(doc.id);
        theirs.title = "Theirs";
        await theirs.save();

        mine.title = "Mine";
        const error = await mine.save().catch((e) => e);
        expect(error).toBeInstanceOf(StaleDocumentError);
        expect(error).toMatchObject({ model: "event", id: doc.id, expected: 1, actual: 2 });
        expect(mine.title).toBe("Shared"); // back to what it was read as, like any failed save
        expect((await event.findById(doc.id)).title).toBe("Theirs");

        await expect(mine.delete()).rejects.toThrow(StaleDocumentError);
        expect(await event.count({ id: doc.id })).toBe(1);

        const fresh = await event.findById(doc.id);
        fresh.title = "Fresh";
        await fresh.save(); // re-read, re-applied: fine
        expect(fresh.version).toBe(3);
      }));

    it("a save of a deleted row is still SaveDeletedError, not stale", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Gone" });
        const copy = await event.findById(doc.id);
        await event.deleteMany({ id: doc.id });
        copy.title = "Edited";
        await expect(copy.save()).rejects.toThrow(SaveDeletedError);
      }));

    it("bulk writes add 1 without checking; only kiri writes the field", () =>
      setup(async ({ event }) => {
        const doc = await event.create({ title: "Bulk" });
        await event.updateMany({ id: doc.id }, { title: "Bulk 2" });
        await event.upsert({ code: null, id: doc.id, title: "Bulk 3" }, { conflict: ["id"] });
        expect((await event.findById(doc.id)).version).toBe(3);
        await expect(event.create({ title: "Set", version: 7 })).rejects.toThrow(/version field/);
        await expect(event.updateMany({ id: doc.id }, { version: 9 })).rejects.toThrow(/version field/);
        const current = await event.findById(doc.id);
        current.version = 99;
        await expect(current.save()).rejects.toThrow(/version field/);
        expect((await event.findById(doc.id)).version).toBe(3);
      }));
  });
});

describe.each(eachIsolatedDialect())("rules across layers, onUpdate, rollback - $name", ({ run }) => {
  const useGlobal = (db) => {
    __resetGlobalStateForTests();
    connect(db);
  };

  it("rules from a mixin, the model and an extension all run, their messages combined", () =>
    run(async (db) => {
      useGlobal(db);
      defineMixin("named", { fields: { name: { type: "char" } }, validate: (r) => (r.name ? {} : { name: ["is needed"] }) });
      const Thing = createModel("thing", {
        mixins: ["named"],
        fields: { id: { type: "integer" }, size: { type: "integer" } },
        validate: (r) => (r.size > 10 ? { size: ["is too big"] } : {}),
      });
      extendModel("thing", { validate: (r) => (r.size < 0 ? { size: ["is negative"] } : {}), timestamps: { createdAt: false, updatedAt: "touchedAt" } });
      await syncModels();
      const error = await Thing.create({ size: 20 }).catch((e) => e);
      expect(error.fieldErrors).toEqual({ name: ["is needed"], size: ["is too big"] });
      expect((await Thing.create({ name: "x", size: -1 }).catch((e) => e)).fieldErrors).toEqual({ size: ["is negative"] });
      const ok = await Thing.create({ name: "ok", size: 1 });
      expect(ok.touchedAt).toBeInstanceOf(Date);
      expect("createdAt" in Thing.schema.fields).toBe(false);
    }));

  it("onUpdate on any field; a rule with the wrong shape is refused, not passed", () =>
    run(async (db) => {
      useGlobal(db);
      let n = 0;
      const Counter = createModel("counter", {
        fields: { id: { type: "integer" }, label: { type: "char", validate: () => true }, edits: { type: "integer", default: 0, onUpdate: () => ++n } },
      });
      await syncModels();
      await expect(Counter.create({ label: "x" })).rejects.toThrow(/must return an array of messages/);
      const c = await Counter.create({});
      await Counter.updateMany({ id: c.id }, { edits: 50 }); // a value given wins over onUpdate
      expect((await Counter.findById(c.id)).edits).toBe(50);
      await Counter.updateMany({ id: c.id }, { label: null });
      expect((await Counter.findById(c.id)).edits).toBe(1);
    }));

  it("a transaction that rolls back puts the document's version and updatedAt back", () =>
    run(async (db) => {
      useGlobal(db);
      const Note = createModel("note", { timestamps: true, version: true, fields: { id: { type: "integer" }, body: { type: "char" } } });
      await syncModels();
      const note = await Note.create({ body: "a" });
      const updatedAt = note.updatedAt.getTime();
      await sleep(5);
      await expect(
        transaction(async () => {
          note.body = "b";
          await note.save();
          expect(note.version).toBe(2);
          throw new Error("undo");
        })
      ).rejects.toThrow("undo");
      expect(note.version).toBe(1);
      expect(note.updatedAt.getTime()).toBe(updatedAt);
      note.body = "c";
      await note.save(); // its version still matches the row: no false stale error
      expect(note.version).toBe(2);
    }));

  it("model definitions refuse what can't work", () => {
    __resetGlobalStateForTests();
    expect(() => createModel("bad1", { fields: { id: { type: "integer" } }, version: "rev", timestamps: true, validate: "nope" })).toThrow(/validate/);
    expect(() => createModel("bad2", { fields: { id: { type: "integer" }, version: { type: "char" } }, version: true })).toThrow(/integer/);
    expect(() => createModel("bad3", { fields: { id: { type: "integer" } }, timestamps: { created: "x" } })).toThrow(/timestamps/);
    expect(() => createModel("bad4", { fields: { id: { type: "integer" }, a: { type: "char", onUpdate: 5 } } })).toThrow(/onUpdate/);
  });
});
