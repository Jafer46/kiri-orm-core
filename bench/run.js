#!/usr/bin/env node
/**
 * kiri-orm benchmark (since 0.3.0): the time kiri adds per operation, and the memory each document
 * keeps, on SQLite and (when KIRI_BENCH_PG is set) Postgres.
 *
 *   npm run bench                 measure this checkout and print the figures
 *   npm run bench:check           compare with another version: see bench/compare.js
 *
 * Options: --save <file> (write the figures as JSON, measured twice keeping the better result),
 * --quick (fewer rounds), --src <dir> (measure the kiri source in <dir>), --json (print JSON only).
 * Postgres: KIRI_BENCH_PG=postgres://user@host:port/db (runs in a throwaway schema it drops after).
 *
 * Each timing is the fastest of several rounds: noise only ever adds time, so the fastest round is
 * the steadiest figure. Timings still drift on a busy machine, so never compare figures taken at
 * different times - bench:check measures both versions side by side instead.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const quick = args.includes("--quick");
const jsonOnly = args.includes("--json"); // print only the results, as JSON (used by bench/compare.js)
// --src <dir>: measure the kiri source in <dir> (another version's checkout) instead of this one.
const srcDir = option("src") ? path.resolve(option("src")) : new URL("../src/", import.meta.url).pathname;
const load = (file) => import(pathToFileURL(path.join(srcDir, file)).href);
const { connect, createModel, syncModels, disconnect, createConnection, closeConnection } = await load("index.js");
const { __resetGlobalStateForTests } = await load("global/state.js");
const ROUNDS = quick ? 3 : 9;
const PASSES = option("save") ? 2 : 1;

if (typeof globalThis.gc !== "function") {
  console.error("Run with node --expose-gc (the npm scripts do), so memory per document can be measured.");
  process.exit(2);
}

/** Microseconds per call of `fn`: the fastest of ROUNDS rounds of `ops` calls, after a warm-up. */
async function time(ops, fn) {
  for (let i = 0; i < Math.min(ops, 500); i++) await fn(i);
  let best = Infinity;
  for (let r = 0; r < ROUNDS; r++) {
    globalThis.gc(); // a collection left over from the last round shouldn't land in this one
    const start = process.hrtime.bigint();
    for (let i = 0; i < ops; i++) await fn(i);
    best = Math.min(best, Number(process.hrtime.bigint() - start) / 1e3 / ops);
  }
  return best;
}

/** Bytes of heap each document keeps alive, over 100,000 documents read with find(). */
async function bytesPerDocument(read) {
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  const keep = [];
  for (let i = 0; i < 200; i++) keep.push(...(await read()));
  globalThis.gc();
  const after = process.memoryUsage().heapUsed;
  const bytes = (after - before) / keep.length;
  keep.length = 0;
  return bytes;
}

async function measure(dialect, connection) {
  __resetGlobalStateForTests();
  connect(connection);
  const Post = createModel("bench_post", {
    fields: {
      id: { type: "integer" },
      title: { type: "char", required: true, maxLength: 120 },
      body: { type: "text" },
      views: { type: "integer", default: 0 },
      published: { type: "boolean", default: false },
      createdAt: { type: "datetime" },
      meta: { type: "json" },
    },
  });
  await syncModels();
  const row = (i) => ({ title: `Post ${i}`, body: "lorem ipsum ".repeat(10), views: i, published: i % 2 === 0, createdAt: new Date(1700000000000 + i), meta: { i, tags: ["a", "b"] } });
  await Post.createMany(Array.from({ length: 1000 }, (_, i) => row(i)));

  const scale = dialect === "sqlite" ? 1 : 0.15; // Postgres round trips are ~50x slower; keep its run short
  const ops = (n) => Math.max(20, Math.round(n * scale * (quick ? 0.3 : 1)));
  const results = {};
  results["findOne by id (µs)"] = await time(ops(20000), (i) => Post.findOne({ id: (i % 1000) + 1 }));
  results["find 500 rows (µs)"] = await time(ops(300), () => Post.find({ published: true }, { limit: 500 }));
  let n = 1000;
  results["create (µs)"] = await time(ops(5000), () => Post.create(row(n++)));
  // Saves rotate over 200 documents, as an app saves many different rows: saving one document over
  // and over let the engine specialize for it, and its timing swung by 50% from one run to the next.
  const docs = await Post.find({}, { limit: 200, orderBy: "id" });
  let saves = 0;
  results["save one field (µs)"] = await time(ops(5000), () => {
    const doc = docs[saves % docs.length];
    doc.views = ++saves;
    return doc.save();
  });
  results["memory per document (bytes)"] = await bytesPerDocument(() => Post.find({}, { limit: 500 }));

  await disconnect();
  return results;
}

async function withPostgresSchema(baseUrl, fn) {
  const schema = `bench_${randomBytes(4).toString("hex")}`;
  const admin = createConnection({ dialect: "postgres", connectionString: baseUrl });
  await admin.raw(`create schema "${schema}"`);
  const url = new URL(baseUrl);
  // synchronous_commit = off: a commit doesn't wait for the server's disk flush, so write timings
  // measure kiri, not the disk (whose flush time swung by 10% between identical runs).
  url.searchParams.set("options", `-c search_path=${schema} -c synchronous_commit=off`);
  try {
    return await fn({ dialect: "postgres", connectionString: url.toString() });
  } finally {
    await admin.raw(`drop schema "${schema}" cascade`);
    await closeConnection(admin);
  }
}

/** Runs `run()` PASSES times and keeps the best (lowest) figure for each metric. */
async function best(run) {
  let out;
  for (let p = 0; p < PASSES; p++) {
    const next = await run();
    out = out ? Object.fromEntries(Object.entries(next).map(([k, v]) => [k, Math.min(v, out[k])])) : next;
  }
  return out;
}

const results = { sqlite: await best(() => measure("sqlite", { dialect: "sqlite", filename: ":memory:" })) };
if (process.env.KIRI_BENCH_PG) {
  results.postgres = await best(() => withPostgresSchema(process.env.KIRI_BENCH_PG, (c) => measure("postgres", c)));
}

const pkg = JSON.parse(readFileSync(path.join(srcDir, "..", "package.json"), "utf8"));
const report = {
  version: pkg.version,
  date: new Date().toISOString(),
  machine: { node: process.version, platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length },
  results,
};

if (jsonOnly) {
  process.stdout.write(JSON.stringify(report));
  process.exit(0);
}

for (const [dialect, metrics] of Object.entries(results)) {
  console.log(`\n${dialect}`);
  for (const [name, value] of Object.entries(metrics)) {
    console.log(`  ${name.padEnd(30)} ${value.toFixed(name.includes("bytes") ? 0 : 1).padStart(9)}`);
  }
}

const saveFile = option("save");
if (saveFile) {
  writeFileSync(saveFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nSaved ${saveFile}`);
}
process.exit(0);
