import { describe, it, expect } from "vitest";
import { eachIsolatedDialect } from "../helpers/isolated-dialects.js";
import { makeApi } from "../helpers/select-fixture.js";
import { sql, renderSql, isSqlFragment } from "../../src/index.js";
import { UniqueViolationError } from "../../src/crud/database-errors.js";
import { withIdentityMap } from "../../src/global/index.js";

/**
 * 0.4.0 stage 7: the `sql` tag and Model.query(). The checks: values are always bound (never in
 * the SQL text), rows come back cast and tracked exactly like find()'s, extra columns are read-only
 * and never saved, and the SQL runs as written.
 */
const MATRIX = eachIsolatedDialect().flatMap((dialect) =>
  ["client", "global"].map((surface) => ({ name: `${dialect.name} / ${surface}`, surface, run: dialect.run }))
);

const MODELS = [
  { name: "writer", fields: { id: { type: "integer", required: true }, name: { type: "char" } } },
  {
    name: "story",
    softDelete: true,
    fields: {
      id: { type: "integer", required: true },
      title: { type: "char", unique: true },
      views: { type: "integer" },
      live: { type: "boolean" },
      meta: { type: "json" },
      at: { type: "datetime" },
      writerId: { type: "integer" },
      label: { type: "char", depends: ["title", "views"], compute: (r) => `${r.title}:${r.views}` },
    },
    relations: { writer: { type: "belongsTo", model: "writer", foreignKey: "writerId" } },
  },
];

async function seed(db) {
  const pg = db.client.config.client === "pg";
  const at = (s) => (pg ? new Date(s) : new Date(s).getTime());
  const json = (v) => (v === null ? null : JSON.stringify(v));
  await db("writer").insert([{ id: 1, name: "Ann" }, { id: 2, name: "Bob" }]);
  await db("story").insert([
    { id: 1, title: "one", views: 5, live: pg ? true : 1, meta: json({ k: 1 }), at: at("2024-01-01T00:00:00Z"), writer_id: 1 },
    { id: 2, title: "two", views: 50, live: pg ? false : 0, meta: null, at: at("2024-06-01T00:00:00Z"), writer_id: 2 },
    { id: 3, title: "gone", views: 70, live: pg ? true : 1, meta: null, at: at("2024-07-01T00:00:00Z"), writer_id: 1, deleted_at: at("2024-08-01T00:00:00Z") },
  ]);
}

describe.each(MATRIX)("sql tag and query() - $name", ({ surface, run }) => {
  const setup = (fn) =>
    run(async (db) => {
      const api = await makeApi(surface, db, MODELS);
      await seed(db);
      return fn({ story: api.handle("story"), writer: api.handle("writer"), api, db });
    });

  it("casts rows exactly like find() and loads relations with `with`", () =>
    setup(async ({ story }) => {
      const viaSql = await story.query(sql`select * from story where id in (${[1, 2]}) order by id`, { with: ["writer"] });
      const viaFind = await story.find({ id: { in: [1, 2] } }, { orderBy: "id", with: ["writer"] });
      const plain = (docs) => docs.map((d) => ({ ...d, writer: { ...d.writer } }));
      expect(plain(viaSql)).toEqual(plain(viaFind));
      expect(viaSql[0].at).toBeInstanceOf(Date);
      expect(viaSql[0].live).toBe(true);
      expect(viaSql[0].meta).toEqual({ k: 1 });
      expect(viaSql[0].label).toBe("one:5");
      expect(viaSql[1].writer.name).toBe("Bob");
    }));

  it("binds values - Dates and booleans compare like a filter does, hostile text stays text", () =>
    setup(async ({ story }) => {
      const after = await story.query(sql`select * from story where at > ${new Date("2024-03-01T00:00:00Z")} and live = ${false}`);
      expect(after.map((s) => s.title)).toEqual(["two"]);
      const evil = "x' or '1'='1";
      expect(await story.query(sql`select * from story where title = ${evil}`)).toEqual([]);
    }));

  it("documents are tracked: save writes only what changed and keeps validation", () =>
    setup(async ({ story }) => {
      const [doc] = await story.query(sql`select * from story where id = ${1}`);
      doc.views = 6;
      await doc.save();
      expect((await story.findById(1)).views).toBe(6);
      doc.title = "two";
      await expect(doc.save()).rejects.toBeInstanceOf(UniqueViolationError);
    }));

  it("a row missing columns is a partial document, like select", () =>
    setup(async ({ story }) => {
      const [doc] = await story.query(sql`select id, title from story where id = ${1}`);
      expect(doc.views).toBeUndefined();
      expect("label" in doc).toBe(false); // its dependencies aren't all there
      doc.title = "uno";
      await doc.save();
      const back = await story.findById(1);
      expect([back.title, back.views]).toEqual(["uno", 5]);
      const [withDeps] = await story.query(sql`select id, title, views from story where id = ${1}`);
      expect(withDeps.label).toBe("uno:5");
    }));

  it("extra columns: camelCased, read-only, in JSON, never saved", () =>
    setup(async ({ story }) => {
      const rows = await story.query(
        sql`select s.*, (select count(*) from story x where x.writer_id = s.writer_id) as same_writer from story s where s.id = ${1}`
      );
      expect(Number(rows[0].sameWriter)).toBe(2); // uncast: Postgres' count(*) is bigint text
      expect(JSON.parse(JSON.stringify(rows[0])).sameWriter).toBeDefined();
      expect(() => {
        "use strict";
        rows[0].sameWriter = 9;
      }).toThrow(TypeError);
      rows[0].views = 8;
      await rows[0].save(); // the extra column isn't part of the UPDATE
      expect((await story.findById(1)).views).toBe(8);
    }));

  it("refuses a column that would hide a field or relation, a missing primary key, a string, unknown options", () =>
    setup(async ({ story }) => {
      await expect(story.query(sql`select id, 1 as writer from story`)).rejects.toThrow(/"writer", which is a relation/);
      await expect(story.query(sql`select title from story`)).rejects.toThrow(/no "id" column/);
      await expect(story.query("select * from story")).rejects.toThrow(/takes an sql fragment/);
      await expect(story.query(sql`select * from story`, { limit: 1 })).rejects.toThrow(/unknown option "limit"/);
    }));

  it("runs exactly as written: soft-deleted rows are there unless the SQL leaves them out", () =>
    setup(async ({ story }) => {
      expect((await story.query(sql`select * from story`)).length).toBe(3);
      expect((await story.query(sql`select * from story where deleted_at is null`)).length).toBe(2);
    }));

  it("composes: fragments, identifiers, join, raw", () =>
    setup(async ({ story }) => {
      const conditions = [sql`views >= ${5}`, sql`${sql.id("title")} like ${"t%"}`];
      const dir = "desc";
      const rows = await story.query(
        sql`select * from ${sql.id("story")} where ${sql.join(conditions, " and ")} order by views ${sql.raw(dir === "desc" ? "desc" : "asc")}`
      );
      expect(rows.map((r) => r.title)).toEqual(["two"]);
    }));

  it("an identity-mapped document is the same object and still gets the extra columns", () =>
    setup(async ({ api }) => {
      const check = async (h) => {
        const a = await h.findById(2);
        const [b] = await h.query(sql`select *, 7 as seven from story where id = ${2}`);
        expect(b).toBe(a);
        expect(b.seven).toBe(7);
      };
      if (surface === "global") await withIdentityMap(() => check(api.handle("story")));
      else await api.client.transaction((tx) => check(tx.models.story));
    }));
});

describe("sql tag rendering", () => {
  it("binds every value, quotes identifiers, keeps a literal ?", () => {
    const q = sql`select * from ${sql.id("t")} where a = ${1} and b in (${["x", "y"]}) and c ? 'k' and d = ${sql`${2}`}`;
    expect(renderSql(q, "postgres")).toEqual({
      text: "select * from ?? where a = ? and b in (?, ?) and c \\? 'k' and d = ?",
      bindings: ["t", 1, "x", "y", 2],
    });
  });
  it("binds Dates and booleans in SQLite's stored form", () => {
    const d = new Date("2024-01-01T00:00:00Z");
    expect(renderSql(sql`${d} ${true}`, "sqlite").bindings).toEqual([d.getTime(), 1]);
    expect(renderSql(sql`${d} ${true}`, "postgres").bindings).toEqual([d, true]);
  });
  it("refuses what can't be a parameter", () => {
    expect(() => sql`${undefined}`).toThrow(/undefined/);
    expect(() => sql`${{ a: 1 }}`).toThrow(/plain object/);
    expect(() => sql`${[]}`).toThrow(/empty array/);
    expect(() => sql`${NaN}`).toThrow();
    expect(() => sql("select 1")).toThrow(/template tag/);
    expect(isSqlFragment(sql`x`)).toBe(true);
    expect(isSqlFragment("x")).toBe(false);
  });
});
