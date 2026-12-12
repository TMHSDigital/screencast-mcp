/**
 * Saved .edit.json and .timeline.json files are read back with the same
 * schemas as a live call, so a value a call would refuse is refused from a
 * spec too.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseEditSpec } from "../utils/editSpec.js";
import { ScreencastError } from "../utils/errors.js";

// The spec is checked before ffmpeg is used, so the test runs where none is
// installed (the publish job).
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  probeMedia: async () => ({ durationSec: 5, videoDurationSec: 5, width: 320, height: 240, fps: 30, audioCodec: null }),
}));

const home = mkdtempSync(join(tmpdir(), "sc-specs-"));
process.env.SCREENCAST_HOME = home;
const f = (name: string) => join(home, name);
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "specs-test", version: "0" });
  await client.connect(b);
});
afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return {
    isError: res.isError === true,
    text: (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n"),
  };
}

const spec = (steps: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, tool: "pipeline", source: { path: f("a.mp4"), size: 1, mtimeMs: 1 }, output: f("o.mp4"), steps, ...extra });

describe("parseEditSpec", () => {
  it("accepts the steps a pipeline call would accept", () => {
    const s = parseEditSpec(spec([{ op: "trim", start: 1, end: 2 }, { op: "fade", in: 0.5 }], { quality: "high" }));
    expect(s.steps.map((x) => x.op)).toEqual(["trim", "fade"]);
    expect(s.quality).toBe("high");
  });

  it("refuses a step value of the wrong type, naming the field", () => {
    expect(() => parseEditSpec(spec([{ op: "fade", in: "1,x" }]), "s.edit.json")).toThrow(/s\.edit\.json has an invalid steps\.0\.in/);
    expect(() => parseEditSpec(spec([{ op: "freeze", duration: 1, at: "1" }]))).toThrow(ScreencastError);
  });

  it("refuses an unknown step, a bad quality and a bad encode", () => {
    expect(() => parseEditSpec(spec([{ op: "nope" }]))).toThrow(/steps\.0/);
    expect(() => parseEditSpec(spec([{ op: "trim", start: 0, end: 1 }], { quality: "ultra" }))).toThrow(/quality/);
    expect(() => parseEditSpec(spec([{ op: "trim", start: 0, end: 1 }], { encode: { codec: 5 } }))).toThrow(/encode/);
  });
});

describe("timeline fromSpec", () => {
  const write = (name: string, args: Record<string, unknown>) => {
    writeFileSync(f(name), JSON.stringify({ version: 1, tool: "timeline", args }));
    return f(name);
  };

  it("refuses a clip value the timeline call would refuse", async () => {
    const r = await call("timeline", { fromSpec: write("gain.timeline.json", { clips: [{ file: f("a.mp4"), gain: "0dB" }] }), dryRun: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("has an invalid clips.0.gain");
  });

  it("refuses a transition and a frame size of the wrong type", async () => {
    const t = await call("timeline", {
      fromSpec: write("tr.timeline.json", { clips: [{ file: f("a.mp4"), transition: { type: "fade", duration: "1" } }] }),
      dryRun: true,
    });
    expect(t.text).toContain("has an invalid clips.0.transition.duration");
    const w = await call("timeline", { fromSpec: write("w.timeline.json", { clips: [{ file: f("a.mp4") }], width: "640" }), dryRun: true });
    expect(w.text).toContain("has an invalid width");
  });

  it("does not take output or overwrite from a spec", async () => {
    const r = await call("timeline", {
      fromSpec: write("out.timeline.json", { clips: [{ file: f("a.mp4") }], output: f("elsewhere.mp4"), overwrite: true }),
      dryRun: true,
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/has an invalid (its args|output|overwrite)|Unrecognized key/i);
  });
});

describe("saved recipe files", () => {
  it("are held to the same allowed folders as the call's own step files", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "sc-specs-out-"));
    mkdirSync(join(home, "recipes"), { recursive: true });
    const layer = { op: "overlay", layers: [{ file: join(elsewhere, "logo.png") }] };
    writeFileSync(join(home, "recipes", "brand.json"), JSON.stringify({ steps: [layer] }));
    writeFileSync(f("a.mp4"), "");
    process.env.SCREENCAST_ALLOWED_DIRS = home;
    try {
      const direct = await call("pipeline", { input: f("a.mp4"), steps: [layer], dryRun: true });
      expect(direct.text).toMatch(/outside the allowed directories/);
      const viaRecipe = await call("pipeline", { input: f("a.mp4"), recipe: "brand", dryRun: true });
      expect(viaRecipe.isError).toBe(true);
      expect(viaRecipe.text).toMatch(/outside the allowed directories/);
    } finally {
      delete process.env.SCREENCAST_ALLOWED_DIRS;
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
