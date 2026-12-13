/** #556: saved specs and recipes refuse fields this server does not know. */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { droppedFields } from "../utils/unknownFields.js";
import { loadSavedRecipes, savedRecipe } from "../utils/recipes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function recipeDir(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "sc-recipes-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
  return dir;
}

describe("droppedFields (#556)", () => {
  it("lists nested keys the parse dropped, through arrays", () => {
    expect(droppedFields({ steps: [{ op: "trim", start: 1, zoomies: 2 }, { op: "x", layers: [{ file: "a", glow: true }] }] }, { steps: [{ op: "trim", start: 1 }, { op: "x", layers: [{ file: "a" }] }] })).toEqual([
      "steps.0.zoomies",
      "steps.1.layers.0.glow",
    ]);
    expect(droppedFields({ a: 1 }, { a: 1, b: 2 })).toEqual([]);
  });
});

describe("saved recipes (#556)", () => {
  it("refuses an unknown step field and a newer recipe version, and says why", () => {
    const dir = recipeDir({
      "ok.json": { version: 1, steps: [{ op: "trim", start: 0, end: 2 }] },
      "typo.json": { steps: [{ op: "trim", start: 0, end: 2, exaxt: true }] },
      "future.json": { version: 2, steps: [{ op: "trim", start: 0, end: 2 }] },
    });
    const { recipes, problems } = loadSavedRecipes(dir);
    expect([...recipes.keys()]).toEqual(["ok"]);
    expect(problems.join("\n")).toMatch(/typo\.json: the recipe has field\(s\) this screencast-mcp does not know: steps\.0\.exaxt/);
    expect(problems.join("\n")).toMatch(/future\.json: recipe version 2 is newer/);
    expect(() => savedRecipe("typo", dir)).toThrow(/steps\.0\.exaxt/);
  });
});

describe("saved edit specs (#556)", () => {
  it("refuse a step field this server does not know", async () => {
    const { writeEditSpec, readEditSpec } = await import("../utils/editSpec.js");
    const dir = mkdtempSync(join(tmpdir(), "sc-spec-"));
    dirs.push(dir);
    const out = join(dir, "out.mp4");
    const path = writeEditSpec(out, { source: { path: join(dir, "in.mp4"), size: 1, mtimeMs: 1 }, steps: [{ op: "trim", start: 0, end: 1 }] } as never);
    expect(readEditSpec(path).steps).toHaveLength(1);
    const { readFileSync } = await import("node:fs");
    const spec = JSON.parse(readFileSync(path, "utf8"));
    spec.steps[0].speedy = true;
    writeFileSync(path, JSON.stringify(spec));
    expect(() => readEditSpec(path)).toThrow(/does not know: steps\.0\.speedy/);
  });
});
