/**
 * Handler branches of speed, concat, get_session and read_events with no
 * test before (#545): speed ranges and its refusals, concat by stream copy
 * (its list file removed) and by re-encode, an arm's get_session, and
 * read_events on a direct log, a stopped session without one, a gap, and
 * the default limit. Real ffmpeg on lavfi clips; nothing is captured.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, probeMedia, runFfmpeg } from "../utils/ffmpeg.js";
import { formatEventsJsonl, type InputEvent } from "../utils/events.js";
import { armStart, getArm } from "../utils/triggers.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

const home = mkdtempSync(join(tmpdir(), "sc-branches-"));
process.env.SCREENCAST_HOME = home;
const f = (name: string) => join(home, name);
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "branches-test", version: "0" });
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
    data: res.structuredContent as Record<string, unknown>,
  };
}

describe.skipIf(!AVAILABLE)("speed and concat handlers (#545)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=4", ...enc, f("a.mp4")]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2", ...enc, f("b.mp4")]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=30:d=2", ...enc, f("small.mp4")]);
  }, 60_000);

  it("speeds up a range and reports the time saved", async () => {
    const r = await call("speed", { input: f("a.mp4"), segments: [{ start: 1, end: 2, factor: 4 }] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.savedSec).toBe(0.75);
    expect((await probeMedia(r.data.outputPath as string)).durationSec).toBeCloseTo(3.25, 1);
  });

  it("refuses both factor and segments, neither, and interpolation on a speed-up", async () => {
    expect((await call("speed", { input: f("a.mp4"), factor: 2, segments: [{ start: 1, end: 2, factor: 4 }] })).text).toContain("not both");
    expect((await call("speed", { input: f("a.mp4") })).text).toContain("Pass factor (the whole clip) or segments (ranges).");
    expect((await call("speed", { input: f("a.mp4"), factor: 2, interpolate: "blend" })).text).toContain("interpolate is for slow motion");
  });

  it("joins matching clips by stream copy and leaves no list file", async () => {
    // A private temp folder, so list files other test files write meanwhile do not count.
    const own = mkdtempSync(join(home, "tmp-"));
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = own;
    try {
      expect(tmpdir()).toBe(own);
      const r = await call("concat", { inputs: [f("a.mp4"), f("b.mp4")] });
      expect(r.isError, r.text).toBe(false);
      expect(r.data.mode).toBe("copy");
      expect(readdirSync(own).filter((n) => n.endsWith(".txt"))).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("re-encodes clips of different sizes and says why", async () => {
    const r = await call("concat", { inputs: [f("a.mp4"), f("small.mp4")] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.mode).toBe("reencode");
    expect(String(r.data.reason)).toBeTruthy();
  });
});

describe("get_session for an arm (#545)", () => {
  it("refuses an unknown arm, and points a started one at its session", async () => {
    expect((await call("get_session", { sessionId: "arm-nope" })).text).toContain('No armed recording with id "arm-nope".');
    const arm = armStart({ conditions: {}, target: "full", timeoutSec: 5, checks: [async () => true], fire: async () => "rec-fired", intervalMs: 10 });
    for (let i = 0; i < 100 && getArm(arm.id)?.status !== "started"; i++) await new Promise((r) => setTimeout(r, 10));
    const r = await call("get_session", { sessionId: arm.id });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.note).toContain("rec-fired");
  });
});

describe("read_events branches (#545)", () => {
  const down = (t: number): InputEvent => ({ t, type: "down", x: 1, y: 1, inFrame: true, button: "left" });

  it("reads a log file given directly, and reports a gap", async () => {
    const log = f("direct.events.jsonl");
    writeFileSync(log, formatEventsJsonl([down(1), { t: 2, type: "gap", x: 0, y: 0, inFrame: false, durationSec: 3, reason: "helper_stalled" }, down(6)]));
    const r = await call("read_events", { input: log });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.eventsPath).toBe(log);
    expect(r.data.truncated).toBe(true);
    expect(r.data.gaps).toHaveLength(1);
    expect(r.data.warning).toContain("missing events in the gaps");
  });

  it("takes only an event log as a direct path, not any JSON Lines file", async () => {
    const other = f("notes.jsonl");
    writeFileSync(other, formatEventsJsonl([down(1)]));
    const r = await call("read_events", { input: other });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is not an event log");
  });

  it("caps the events at the default limit and says how many more matched", async () => {
    const log = f("many.events.jsonl");
    writeFileSync(log, formatEventsJsonl(Array.from({ length: 201 }, (_, i) => down(i * 0.1))));
    const r = await call("read_events", { input: log });
    expect(r.data.returned).toBe(200);
    expect(r.data.note).toMatch(/^1 more matched/);
  });

  it("refuses a stopped session recorded without an event log", async () => {
    const { getStore } = await import("../context.js");
    writeFileSync(f("no-ev.mp4"), "placeholder");
    getStore().create({ id: "no-ev", target: "full", outputPath: f("no-ev.mp4"), fps: 30, quality: "standard", pid: null, status: "stopped", startedAt: new Date().toISOString() });
    expect((await call("read_events", { sessionId: "no-ev" })).text).toContain("recorded without an event log");
  });
});
