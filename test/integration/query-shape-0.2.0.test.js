import { describe, it, expect } from "vitest";
import { connect, createModel, syncModels } from "../../src/global/index.js";
import { __resetGlobalStateForTests } from "../../src/global/state.js";
import { SaveDeletedError } from "../../src/global/errors.js";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";

/** 0.2.0 performance fixes: the SQL each query sends, and that results didn't change. */
const useGlobal = (db) => {
  __resetGlobalStateForTests();
  connect(db);
};
async function capture(db, fn) {
  const sqls = [];
  const listener = (q) => sqls.push(q.sql);
  db.on("query", listener);
  try {
    const result = await fn();
    return { result, sqls: sqls.filter((s) => /^\s*select/i.test(s)) };
  } finally {
    db.removeListener("query", listener);
  }
}

describe.each(eachIsolatedDialect())("0.2.0 query shapes - $name", ({ name: dialect, run }) => {
  const models = () => {
    const Author = createModel("author", { fields: { id: { type: "integer" }, name: { type: "char" } } });
    const Post = createModel("post", {
      fields: { id: { type: "integer" }, authorId: { type: "integer" }, title: { type: "char" } },
      relations: {
        author: { type: "belongsTo", model: "author", foreignKey: "authorId" },
        comments: { type: "hasMany", model: "comment", foreignKey: "postId" },
        tags: { type: "belongsToMany", model: "tag", through: "post_tag", foreignKey: "post_id", otherKey: "tag_id" },
      },
    });
    const Comment = createModel("comment", { fields: { id: { type: "integer" }, postId: { type: "integer" }, body: { type: "char" } } });
    const Tag = createModel("tag", { fields: { id: { type: "integer" }, name: { type: "char" } } });
    seed.models = { Author, Comment, Tag };
    return Post;
  };
  const seed = async (Post) => {
    const { Author, Comment, Tag } = seed.models;
    await Author.createMany([{ id: 1, name: "Ann" }]);
    await Tag.createMany([{ id: 1, name: "ai" }, { id: 2, name: "db" }, { id: 3, name: "js" }]);
    await Post.createMany([
      { id: 1, authorId: 1, title: "Émile and the SQL", tags: [1, 2] },
      { id: 2, authorId: 1, title: "émile again", tags: [2, 3] },
      { id: 3, authorId: 1, title: "Nothing here", tags: [] },
    ]);
    await Comment.createMany(Array.from({ length: 12 }, (_, i) => ({ postId: (i % 2) + 1, body: `c${i}` })));
  };

  it("ilike: Postgres sends its own ILIKE; both match case-insensitively, non-ASCII included", () =>
    run(async (db) => {
      useGlobal(db);
      const Post = models();
      await syncModels();
      await seed(Post);
      const { result, sqls } = await capture(db, () => Post.find([["title", "ilike", "%ÉMILE%"]], { orderBy: "id" }));
      expect(result.map((p) => p.id)).toEqual([1, 2]);
      if (dialect === "postgres") {
        expect(sqls[0]).toMatch(/ ilike /i);
        expect(sqls[0]).not.toMatch(/lower\(/i);
      }
    }));

  it("a limited relation of ONE parent is a plain LIMIT; of several, still the right rows per parent", () =>
    run(async (db) => {
      useGlobal(db);
      const Post = models();
      await syncModels();
      await seed(Post);
      const one = await capture(db, () => Post.findOne({ id: 1 }, { with: { comments: { orderBy: "-id", limit: 3 } } }));
      expect(one.result.comments.map((c) => c.body)).toEqual(["c10", "c8", "c6"]);
      expect(one.sqls.join(" ")).not.toMatch(/row_number/i);

      const many = await capture(db, () => Post.find([["id", "in", [1, 2]]], { orderBy: "id", with: { comments: { orderBy: "-id", limit: 2, offset: 1 } } }));
      expect(many.result.map((p) => p.comments.map((c) => c.body))).toEqual([["c8", "c6"], ["c9", "c7"]]);
      expect(many.sqls.join(" ")).toMatch(/row_number/i);

      const oneTag = await capture(db, () => Post.findOne({ id: 1 }, { with: { tags: { orderBy: "-name", limit: 1 } } }));
      expect(oneTag.result.tags.map((t) => t.name)).toEqual(["db"]);
      expect(oneTag.sqls.join(" ")).not.toMatch(/row_number/i);
    }));

  it("belongsToMany is one joined query; a tag shared by two posts is one object", () =>
    run(async (db) => {
      useGlobal(db);
      const Post = models();
      await syncModels();
      await seed(Post);
      const { result, sqls } = await capture(db, () => Post.find({}, { orderBy: "id", with: ["tags"] }));
      expect(sqls).toHaveLength(2); // posts, tags joined to the pivot
      expect(result.map((p) => p.tags.map((t) => t.name).sort())).toEqual([["ai", "db"], ["db", "js"], []]);
      const shared = (p) => p.tags.find((t) => t.name === "db");
      expect(shared(result[0])).toBe(shared(result[1]));
    }));

  it("save() without hooks: still SaveDeletedError for a deleted row, and the document goes back", () =>
    run(async (db) => {
      useGlobal(db);
      const Post = models();
      await syncModels();
      await seed(Post);
      const post = await Post.findOne({ id: 3 });
      await db("post").where({ id: 3 }).delete();
      post.title = "changed";
      await expect(post.save()).rejects.toBeInstanceOf(SaveDeletedError);
      expect(post.title).toBe("Nothing here");
    }));
});
