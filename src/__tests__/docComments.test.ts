/** A doc comment sits on its declaration: two stacked doc comments mean one
 * was left behind when code moved (#501, #604). */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" ? [] : sources(p);
    return /\.ts$/.test(n) ? [p] : [];
  });
}

describe("doc comments", () => {
  it("are never stacked on top of another doc comment", () => {
    const stacked: string[] = [];
    for (const file of sources(SRC)) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      // The first block is the file header, which may sit above a declaration's own.
      const headerEnd = lines.findIndex((l) => l.trimEnd().endsWith("*/"));
      for (let i = 0; i < lines.length - 1; i++) {
        if (i === headerEnd) continue;
        if (lines[i]!.trimEnd().endsWith("*/") && lines[i + 1]!.trim().startsWith("/**")) {
          stacked.push(`${file.slice(SRC.length + 1)}:${i + 2}`);
        }
      }
    }
    expect(stacked).toEqual([]);
  });
});
