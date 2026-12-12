// The GitHub Action turns its inputs into `record` flags in a PowerShell
// block (#481). A flag renamed in the CLI and missed there would fail the
// Action at run time with "Unknown record option"; this catches it first.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RECORD_FLAGS } from "../cli.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const action = readFileSync(join(root, "action.yml"), "utf8");
const known = new Set(RECORD_FLAGS.map((f) => f.flag));

/** The input names under `inputs:`, up to `outputs:`. */
function actionInputs(): Set<string> {
  const block = action.slice(action.indexOf("\ninputs:"), action.indexOf("\noutputs:"));
  return new Set([...block.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]!));
}

describe("action.yml and the record flags (#481)", () => {
  it("passes only flags record knows", () => {
    const used = [...action.matchAll(/'(--[a-z][a-z-]*)'/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(10);
    expect(used.filter((f) => !known.has(f))).toEqual([]);
  });

  it("has the input each table row names, and passes its flag", () => {
    const inputs = actionInputs();
    for (const f of RECORD_FLAGS.filter((x) => x.actionInput)) {
      expect(inputs.has(f.actionInput!), `${f.flag} -> input ${f.actionInput}`).toBe(true);
      expect(action.includes(`'${f.flag}'`), `${f.flag} is passed`).toBe(true);
    }
  });

  it("hands npx no input values, only the name of the variable that holds them", () => {
    const npx = action.split(/\r?\n/).filter((l) => /&\s*npx\b/.test(l));
    expect(npx.length).toBeGreaterThan(0);
    for (const line of npx) {
      expect(line).toContain("--args-env");
      expect(line).not.toContain("@cliArgs");
      expect(line).not.toMatch(/\$env:SC_(?!PACKAGE\b)/);
    }
  });

  it("looks up only its own PR comment, not any comment carrying the marker", () => {
    const lookups = action.split(/\r?\n/).filter((l) => /issues\/\$env:SC_PR\/comments/.test(l) && /--jq/.test(l));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toContain(".user.login == env.SC_ME");
    expect(lookups[0]).toContain("contains(env.SC_MARKER)");
    expect(action).toContain("'github-actions[bot]'");
  });

  it("lists every flag in the usage text", async () => {
    const { USAGE } = await import("../cli.js");
    for (const f of known) expect(USAGE).toContain(`  ${f}`);
  });
});
