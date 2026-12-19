#!/usr/bin/env node
/**
 * Compares this checkout with another version of kiri, on this machine, now (since 0.3.0):
 *
 *   npm run bench:check                        your uncommitted changes vs the last commit (HEAD)
 *   npm run bench:check -- master              vs any git ref: a branch, tag or commit
 *   npm run bench:check -- master --budget 5 --pg-budget 15 --rounds 4 --quick
 *
 * The other version is checked out into a temporary git worktree (removed afterwards), and the two
 * are measured in alternating runs - old, new, new, old, ... - so a machine that speeds up or slows
 * down during the comparison affects both sides alike. Each figure is the median of its runs, shown
 * with its spread. A figure counts as a regression when its median is more than the budget worse -
 * `--budget` for SQLite (default 5%), `--pg-budget` for Postgres (default 15%) - AND its runs don't
 * overlap the other version's (see isRegression()). A flagged figure is measured again, with as many
 * rounds more, before it counts. Exits 1 on a regression.
 *
 * Figures bench/run.js marks informational (the raw driver's, and kiri's overhead over it) are shown
 * with "(info)" and never counted as regressions.
 *
 * Set KIRI_BENCH_PG to include Postgres (see bench/run.js).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const ref = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "HEAD";
// Percent a figure may get worse. Postgres runs as a separate server process, so on one machine its
// timings vary 5-15% between identical runs (more on 2 cores); SQLite runs inside the benchmark and
// stays within a few percent.
const budgets = { sqlite: Number(option("budget", 5)), postgres: Number(option("pg-budget", 15)) };
const rounds = Number(option("rounds", 4));
const quick = args.includes("--quick");

const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const label = git("rev-parse", "--short", ref);
const worktree = mkdtempSync(path.join(os.tmpdir(), "kiri-bench-"));
rmSync(worktree, { recursive: true, force: true });
git("worktree", "add", "--detach", worktree, ref);

function measure(srcDir) {
  const out = execFileSync(
    process.execPath,
    ["--expose-gc", path.join(here, "run.js"), "--json", "--src", srcDir, ...(quick ? ["--quick"] : [])],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }
  );
  const report = JSON.parse(out);
  for (const name of report.informational ?? []) informational.add(name);
  return report.results;
}

/** Figures run.js marks as informational (the driver's own, and kiri's overhead over it). */
const informational = new Set();

/** Adds one run's figures to the samples kept per dialect and metric. */
function merge(into, next) {
  for (const [dialect, metrics] of Object.entries(next)) {
    into[dialect] ??= {};
    for (const [name, value] of Object.entries(metrics)) (into[dialect][name] ??= []).push(value);
  }
}

/** The q-th quantile (0..1) of `values`, interpolated. */
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo);
}

/**
 * Per dialect and metric: the median of its runs, and the middle half of them (25th to 75th
 * percentile). Within one run each figure is already its fastest round; across runs the median is
 * used, because a whole process now and then lands in a faster or slower JIT state by chance.
 */
function figures(samples) {
  return Object.fromEntries(
    Object.entries(samples).map(([dialect, metrics]) => [
      dialect,
      Object.fromEntries(
        Object.entries(metrics).map(([name, values]) => [
          name,
          { median: quantile(values, 0.5), low: quantile(values, 0.25), high: quantile(values, 0.75) },
        ])
      ),
    ])
  );
}

/**
 * A regression: the median is more than `budget` percent worse AND the two middle halves don't
 * overlap (the faster quarter of the new runs is still slower than the slower quarter of the old
 * ones). On a busy machine identical code differs by 5-15% between runs; that difference shows as
 * overlapping runs and is reported as noise, not as a regression.
 */
function isRegression(dialect, before, after) {
  return ((after.median - before.median) / before.median) * 100 > budgets[dialect] && after.low > before.high;
}

let regressions = 0;
try {
  // The other version resolves its dependencies (knex, drivers) through this checkout's.
  if (!existsSync(path.join(worktree, "node_modules"))) {
    symlinkSync(path.join(root, "node_modules"), path.join(worktree, "node_modules"), "junction");
  }
  const sides = { before: { src: path.join(worktree, "src"), results: {} }, after: { src: path.join(root, "src"), results: {} } };
  const runRounds = (count, from) => {
    for (let r = from; r < from + count; r++) {
      const order = r % 2 === 0 ? ["before", "after"] : ["after", "before"];
      for (const side of order) {
        process.stderr.write(`round ${r + 1}: measuring ${side === "before" ? label : "this checkout"}...\n`);
        merge(sides[side].results, measure(sides[side].src));
      }
    }
  };
  const flagged = () =>
    Object.entries(figures(sides.after.results)).flatMap(([dialect, metrics]) =>
      Object.entries(metrics).filter(([name, after]) => {
        const before = figures(sides.before.results)[dialect]?.[name];
        return before !== undefined && !informational.has(name) && isRegression(dialect, before, after);
      })
    );
  runRounds(rounds, 0);
  let confirmed = false;
  if (flagged().length) {
    process.stderr.write(`${flagged().length} figure(s) over budget: measuring ${rounds} more rounds to confirm...\n`);
    runRounds(rounds, rounds);
    confirmed = true;
  }

  const total = confirmed ? rounds * 2 : rounds;
  console.log(`\n${label} (before) vs this checkout (after), median of ${total} alternating runs each`);
  const beforeFigures = figures(sides.before.results);
  const spread = (f) => `±${(((f.high - f.low) / 2 / f.median) * 100).toFixed(0)}%`;
  for (const [dialect, metrics] of Object.entries(figures(sides.after.results))) {
    console.log(`\n${dialect} (budget ${budgets[dialect]}%)`);
    console.log(`  ${"".padEnd(34)} ${"before".padStart(15)} ${"after".padStart(15)}   change`);
    for (const [name, after] of Object.entries(metrics)) {
      const before = beforeFigures[dialect]?.[name];
      const digits = name.includes("bytes") ? 0 : 1;
      const show = (f) => `${f.median.toFixed(digits)} ${spread(f).padStart(4)}`.padStart(15);
      if (!before) {
        console.log(`  ${name.padEnd(34)} ${"-".padStart(15)} ${show(after)}`);
        continue;
      }
      const change = ((after.median - before.median) / before.median) * 100;
      const info = informational.has(name);
      const regressed = !info && isRegression(dialect, before, after);
      if (regressed) regressions++;
      const note = info ? "   (info)" : regressed ? "   REGRESSION" : change > budgets[dialect] ? "   (within noise: runs overlap)" : "";
      console.log(`  ${name.padEnd(34)} ${show(before)} ${show(after)}   ${change >= 0 ? "+" : ""}${change.toFixed(1)}%${note}`);
    }
  }
  console.log(regressions ? `\n${regressions} regression(s) over budget.` : `\nNo regression over budget.`);
} finally {
  git("worktree", "remove", "--force", worktree);
}
process.exit(regressions ? 1 : 0);
