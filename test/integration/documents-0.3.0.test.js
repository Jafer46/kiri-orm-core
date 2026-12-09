import { describe, it, expect } from "vitest";
import isPlainObject from "lodash/isPlainObject.js";
import { connect, createModel, syncModels, withIdentityMap, createRepository, ENTITY_META } from "../../src/index.js";
import { createClient } from "../../src/client/create-client.js";
import { __resetGlobalStateForTests, state } from "../../src/global/state.js";
import { DOCUMENT_PROTOTYPE, __documentsGivenPrototypeLate } from "../../src/uow/entity.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/**
 * 0.3.0: every document shares one prototype holding save() and delete(), instead of getting its
 * own copies on every row read. Everything code can observe about a document's data must be
 * exactly what it was in 0.2.0, and no read or write path may take the slow route of giving a
 * document its prototype after creation.
 */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};

function defineModels() {
  const Author = createModel("author", { fields: { id: { type: "integer" }, name: { type: "char" } } });
  const Post = createModel("post", {
    fields: {
      id: { type: "integer" },
      title: { type: "char", required: true },
      views: { type: "integer", default: 0 },
      meta: { type: "json" },
      publishedAt: { type: "datetime" },
      authorId: { type: "integer" },
      shout: { type: "char", depends: ["title"], compute: (post) => post.title?.toUpperCase() },
    },
    relations: { author: { type: "belongsTo", model: "author", foreignKey: "authorId" } },
  });
  return { Author, Post };
}

/** What 0.2.0 showed for a document: its fields and computed values as own enumerable properties. */
function expectLooksLike020(doc, expectedKeys) {
  expect(Object.keys(doc)).toEqual(expectedKeys);
  const plain = Object.fromEntries(expectedKeys.map((k) => [k, doc[k]]));
  expect(JSON.parse(JSON.stringify(doc))).toEqual(JSON.parse(JSON.stringify(plain)));
  expect(Object.getOwnPropertySymbols({ ...doc })).toEqual([]);
  expect({ ...doc }.save).toBeUndefined();
  expect({ ...doc }[ENTITY_META]).toBeUndefined();
  expect("save" in doc && "delete" in doc).toBe(true);
  expect(Object.keys(doc)).not.toContain("save");
  expect(doc.constructor).toBe(Object);
  expect(isPlainObject(doc)).toBe(true);
  expect(structuredClone(doc)).toEqual(plain);
  expect(() => {
    doc.save = () => {}; // ES modules are strict: assigning a read-only property throws, as in 0.2.0
  }).toThrow(TypeError);
  expect(Object.getPrototypeOf(doc)).toBe(DOCUMENT_PROTOTYPE);
}

describe.each(eachIsolatedDialect())("documents share one prototype - $name", ({ run }) => {
  it("look exactly as before to JSON, Object.keys, spread, `in`, structuredClone and lodash", () =>
    run(async (db) => {
      useGlobal(db);
      const { Author, Post } = defineModels();
      await syncModels();
      const author = await Author.create({ name: "Ann" });
      await Post.create({ title: "hello", meta: { tags: ["a"] }, publishedAt: new Date(0), authorId: author.id });

      const keys = ["id", "title", "views", "meta", "publishedAt", "authorId", "shout"];
      expectLooksLike020(await Post.findOne({ title: "hello" }), keys);
      expectLooksLike020((await Post.find({}))[0], keys);
      expectLooksLike020(await Post.findOne({ title: "hello" }, { select: ["title"] }), ["id", "title"]);
      expectLooksLike020(await Post.findOne({ title: "hello" }, { select: ["title", "shout"] }), ["id", "title", "shout"]);
      const withAuthor = await Post.findOne({ title: "hello" }, { with: ["author"] });
      expect(withAuthor.author.name).toBe("Ann");
      expect(JSON.parse(JSON.stringify(withAuthor)).author.name).toBe("Ann");
    }));

  it("are created with the prototype on every read and write path, never given it late", () =>
    run(async (db) => {
      useGlobal(db);
      const { Author, Post } = defineModels();
      await syncModels();
      const before = __documentsGivenPrototypeLate();

      const author = await Author.create({ name: "Ann" });
      const created = await Post.create({ title: "a", authorId: author.id });
      const many = await Post.createMany([{ title: "b" }, { title: "c" }]);
      const upserted = await Post.upsert({ id: created.id, title: "a2" }, { conflict: ["id"] });
      const upsertedMany = await Post.upsertMany([{ id: 50, title: "z" }], { conflict: ["id"] });
      const found = await Post.find({}, { orderBy: "id" });
      const one = await Post.findOne({ id: created.id });
      const page = await Post.paginate({}, { page: 1, perPage: 2 });
      const withRelation = await Post.find({}, { with: ["author"] });
      const mapped = await withIdentityMap(async () => [await Post.findOne({ id: created.id }), ...(await Post.find({}))]);

      for (const doc of [created, ...many, upserted, ...upsertedMany, ...found, one, ...page.items, ...withRelation, ...mapped]) {
        expect(Object.getPrototypeOf(doc)).toBe(DOCUMENT_PROTOTYPE);
      }
      expect(__documentsGivenPrototypeLate() - before).toBe(0);

      one.title = "saved";
      await one.save();
      expect((await Post.findOne({ id: one.id })).title).toBe("saved");
      await many[0].delete();
      expect(await Post.findOne({ id: many[0].id })).toBeNull();
    }));

  it("a detached `doc.save` still saves its document; through a Proxy it says what's wrong", () =>
    run(async (db) => {
      useGlobal(db);
      const { Post } = defineModels();
      await syncModels();
      const doc = await Post.create({ title: "before" });
      const { save } = doc; // as 0.2.0: a function tied to its document
      doc.title = "after";
      await save();
      expect((await Post.findOne({ id: doc.id })).title).toBe("after");
      const proxied = new Proxy(doc, {});
      expect(() => proxied.save()).toThrow(/isn't a document - a Proxy/);
    }));

  it("a bare Repository still returns plain objects", () =>
    run(async (db) => {
      useGlobal(db);
      const { Post } = defineModels();
      await syncModels();
      await Post.create({ title: "plain" });
      const repo = createRepository(db, state.registry.getModel("post"), undefined, state.registry);
      const [record] = await repo.find({});
      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect("save" in record).toBe(false);
    }));
});

describe("documents share one prototype - Client API", () => {
  it("each unit of work's documents save through that unit of work, with no prototype per unit of work", async () => {
    const client = createClient(
      { dialect: "sqlite", filename: ":memory:" },
      { models: [{ name: "account", fields: { id: { type: "integer" }, owner: { type: "char" }, balance: { type: "integer" } } }] }
    );
    await client.sync();
    const before = __documentsGivenPrototypeLate();
    const outside = await client.models.account.create({ owner: "ann", balance: 1 });
    await client.transaction(async (tx) => {
      const inside = await tx.models.account.findOne({ owner: "ann" });
      expect(inside).not.toBe(outside); // the transaction has its own identity map
      expect(Object.getPrototypeOf(inside)).toBe(Object.getPrototypeOf(outside));
      inside.balance = 2;
      await inside.save();
    });
    expect((await client.models.account.findOne({ owner: "ann" })).balance).toBe(2);
    outside.owner = "amy";
    await outside.save();
    expect((await client.models.account.findOne({ id: outside.id })).owner).toBe("amy");
    expect(Object.getPrototypeOf(outside)).toBe(DOCUMENT_PROTOTYPE);
    expect(__documentsGivenPrototypeLate() - before).toBe(0);
    await client.close();
  });
});
