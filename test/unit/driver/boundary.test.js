import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 0.3.0: how each database driver runs a statement lives in src/driver/ and nowhere else, so the
 * rest of kiri sees one row shape and adding a driver is one more file there. This test keeps it
 * that way: driver-specific calls anywhere else in src/ fail it.
 */
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src");
const DRIVER_SPECIFIC = [
  [/\.raw\(\s*true\s*\)/, "better-sqlite3's raw mode"],
  [/\browMode\b/, "pg's rowMode"],
  [/\bconnection\.prepare\(/, "preparing a better-sqlite3 statement"],
  [/\bconnection\.query\(/, "running a pg query"],
  [/\.columns\(\)/, "reading a better-sqlite3 statement's columns"],
  [/_queryQueue|_activeQuery/, "pg client internals"],
];

function filesUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : full.endsWith(".js") ? [full] : [];
  });
}

describe("driver adapter boundary", () => {
  it("driver-specific calls appear only in src/driver/", () => {
    const outside = filesUnder(src).filter((file) => !file.startsWith(path.join(src, "driver") + path.sep));
    const found = [];
    for (const file of outside) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line)) return; // comments may mention them
        for (const [pattern, what] of DRIVER_SPECIFIC) {
          if (pattern.test(line)) found.push(`${path.relative(src, file)}:${i + 1} ${what}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});
