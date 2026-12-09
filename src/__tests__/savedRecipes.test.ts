// A team's own pipeline recipes (#496): SCREENCAST_HOME/recipes/<name>.json,
// checked against the step schema, usable by name in pipeline { recipe }, and
// listed in the screencast://recipes resource.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const home = mkdtempSync(join(tmpdir(), "sc-recipes-"));
process.env.SCREENCAST_HOME = home;
const dir = join(home, "recipes");
mkdirSync(dir, { recursive: true });
const write = (name: string, body: unknown) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

write("brand.json", {
  description: "Our look: a vivid grade, the slate backdrop, a 1080p mp4.",
  steps: [{ op: "color", preset: "vivid" }, { op: "backdrop", preset: "desktop" }, { op: "export_preset", platform: "youtube" }],
});
write("broken.json", "{ not json");
write("badstep.json", { steps: [{ op: "zoom", maxZoom: 999 }] });
write("pr_demo.json", { steps: [{ op: "cut_idle" }] });
write("has space.json", { steps: [{ op: "cut_idle" }] });

const { loadSavedRecipes, savedRecipe } = await import("../utils/recipes.js");

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("saved recipes (#496)", () => {
  it("loads valid files and says what is wrong with the rest", () => {
    const { recipes, problems } = loadSavedRecipes(dir);
    expect([...recipes.keys()]).toEqual(["brand"]);
    expect(recipes.get("brand")?.steps.map((s) => s.op)).toEqual(["color", "backdrop", "export_preset"]);
    expect(problems.find((p) => p.startsWith("broken.json:"))).toBeDefined();
    expect(problems.find((p) => p.startsWith("badstep.json:"))).toMatch(/steps\.0/);
    expect(problems.find((p) => p.startsWith("pr_demo.json:"))).toMatch(/built-in recipe, which wins/);
    expect(problems.find((p) => p.startsWith("has space.json:"))).toMatch(/letters, digits/);
  });

  it("finds one by name, and names the choices when it cannot", () => {
    expect(savedRecipe("brand", dir).description).toMatch(/Our look/);
    expect(() => savedRecipe("nope", dir)).toThrow(/Unknown recipe "nope"/);
    expect(() => savedRecipe("badstep", dir)).toThrow(/could not be used/);
    try {
      savedRecipe("nope", dir);
    } catch (err) {
      expect((err as { hint?: string }).hint ?? String(err)).toMatch(/brand/);
    }
  });

  it("lists built-in and saved recipes in screencast://recipes", async () => {
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    const client = new Client({ name: "recipes", version: "0" });
    await client.connect(b);
    try {
      const res = await client.readResource({ uri: "screencast://recipes" });
      const body = JSON.parse((res.contents[0] as { text: string }).text) as { builtIn: string[]; saved: Array<{ name: string }>; problems?: string[] };
      expect(body.builtIn).toEqual(["pr_demo", "tutorial", "social_reel"]);
      expect(body.saved.map((r) => r.name)).toEqual(["brand"]);
      expect(body.problems?.length).toBe(4);
    } finally {
      await client.close();
    }
  });
});

const AVAILABLE = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"]).status === 0;

describe.skipIf(!AVAILABLE)("pipeline { recipe } with a saved recipe (#496)", () => {
  let client: Client;
  let input = "";
  beforeAll(async () => {
    input = join(home, "clip.mp4");
    const res = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=15:duration=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", input]);
    if (res.status !== 0) throw new Error(String(res.stderr));
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "recipes", version: "0" });
    await client.connect(b);
  });
  afterAll(async () => client?.close());

  const pipeline = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "pipeline", arguments: { input, dryRun: true, ...args } });
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    return { isError: res.isError === true, text };
  };

  it("expands it, with the call's steps laid over it as for a built-in", async () => {
    const res = await pipeline({ recipe: "brand", steps: [{ op: "backdrop", preset: "amber" }, { op: "trim", start: 0, end: 1 }] });
    expect(res.isError, res.text).toBe(false);
    const plan = JSON.parse(res.text) as { recipe: string; expandedSteps: Array<Record<string, unknown>> };
    expect(plan.recipe).toBe("brand");
    // The call's backdrop replaces the saved one; its trim goes first.
    expect(plan.expandedSteps).toEqual([
      { op: "trim", start: 0, end: 1 },
      { op: "color", preset: "vivid" },
      { op: "backdrop", preset: "amber" },
      { op: "export_preset", platform: "youtube" },
    ]);
  });

  it("refuses an unknown name with the list", async () => {
    const res = await pipeline({ recipe: "nope" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Unknown recipe "nope"/);
    expect(res.text).toMatch(/brand/);
  });
});
