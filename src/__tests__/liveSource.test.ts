/**
 * Looking at a recording while it runs (#527): which file part is read, the
 * default window, refusals, the live event log, and contact_sheet,
 * sample_frames and read_events on a fragmented mp4 that ffmpeg is still
 * writing. The "recording" is a synthetic ffmpeg source, never the screen.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg } from "../utils/ffmpeg.js";
import { FRAGMENTED_MP4 } from "../utils/targets.js";
import { liveEvents, liveFile, lookSource } from "../utils/liveSource.js";
import type { SessionRecord } from "../utils/sessions.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

const home = mkdtempSync(join(tmpdir(), "sc-live-"));
process.env.SCREENCAST_HOME = home;

const base = (over: Partial<SessionRecord>): SessionRecord =>
  ({ id: "s", target: "full", outputPath: join(home, "out.mp4"), fps: 30, quality: "standard", pid: null, status: "recording", startedAt: new Date(1_000).toISOString(), ...over }) as SessionRecord;

describe("liveFile", () => {
  it("reads the part being written, else the last finished part, else the output", () => {
    expect(liveFile(base({}))).toEqual({ path: join(home, "out.mp4"), partial: false });
    const parts = [{ path: "p1.mp4", durationSec: 3 }, { path: "p2.mp4", durationSec: 2 }];
    expect(liveFile(base({ segments: { parts, current: { path: "p3.mp4", startMs: 5 } } as never }))).toEqual({ path: "p3.mp4", partial: true });
    expect(liveFile(base({ segments: { parts: [], current: { path: "p1.mp4", startMs: 5 } } as never }))).toEqual({ path: "p1.mp4", partial: false });
    // Paused: nothing is being written; the last part is complete.
    expect(liveFile(base({ status: "paused", segments: { parts } as never }))).toEqual({ path: "p2.mp4", partial: true });
  });
});

describe("liveEvents", () => {
  it("converts what the helper has logged so far, with a torn last line", () => {
    const raw = join(home, "live.events.raw");
    writeFileSync(raw, "1500.0,down,300,250,left\n1600.0,up,300,250,left\n17");
    const rec = base({ videoStartMs: 1_000, events: { path: join(home, "live.events.jsonl"), keys: "masked", raw, frame: { x: 100, y: 50, w: 640, h: 360 } } });
    const ev = liveEvents(rec, 3_000);
    expect(ev.map((e) => [e.type, e.t])).toEqual([["down", 0.5], ["up", 0.6]]);
    expect(() => liveEvents(base({ events: { path: "x", keys: "masked" } }))).toThrow(/no live event log/);
  });

  it("cuts a pause out of the clock, as stop_recording does", () => {
    const raw = join(home, "paused.events.raw");
    // Part 1 ran 1.0-3.0 s epoch, paused until 5.0 s, part 2 runs since.
    writeFileSync(raw, "2000.0,down,300,250,left\n4000.0,down,300,250,left\n5500.0,down,300,250,left\n");
    const rec = base({
      videoStartMs: 3_000,
      segments: { parts: [{ path: "p1.mp4", startMs: 1_000, durationSec: 2 }], current: { path: "p2.mp4", startMs: 5_000 } } as never,
      events: { path: join(home, "paused.events.jsonl"), keys: "masked", raw, frame: { x: 100, y: 50, w: 640, h: 360 } },
    });
    // The click during the pause (4.0 s) is dropped; the one after it lands 0.5 s into part 2.
    expect(liveEvents(rec, 6_000).map((e) => e.t)).toEqual([1, 2.5]);
  });
});

describe.skipIf(!AVAILABLE)("a running recording, read while ffmpeg writes it (#527)", { timeout: 120_000 }, () => {
  let client: Client;
  let writer: ChildProcess | null = null;
  const growing = join(home, "growing.mp4");
  const finished = join(home, "finished.mp4");

  beforeAll(async () => {
    // A finished 40 s fragmented recording, for the default window.
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=40", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-pix_fmt", "yuv420p", ...FRAGMENTED_MP4, finished]);
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "live-test", version: "0" });
    await client.connect(b);
    const { getStore } = await import("../context.js");
    getStore().create(base({ id: "live-done", outputPath: finished }));
    getStore().create(base({ id: "live-replay", outputPath: finished, replay: { dir: join(home, "replay", "buf-live") } as never }));
    getStore().create(base({ id: "live-empty", outputPath: join(home, "nothing-yet.mp4") }));
    getStore().create(base({ id: "live-grow", outputPath: growing }));
  });
  afterAll(async () => {
    // The folder cannot be removed while the writer still holds its file.
    if (writer && writer.exitCode === null && writer.signalCode === null) {
      const exited = new Promise((r) => writer!.once("exit", r));
      writer.kill();
      await exited;
    }
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return {
      isError: res.isError === true,
      text: (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      data: res.structuredContent as Record<string, unknown>,
    };
  };

  it("defaults a running session to its last 30 s and removes its copy", async () => {
    const { getStore } = await import("../context.js");
    const src = await lookSource(getStore(), { sessionId: "live-done" });
    expect(src.live?.recordedSec).toBeCloseTo(40, 0);
    // The copy holds only the fragments the last 30 s need (#572): its clock
    // starts offsetSec into the recording.
    expect(src.offsetSec).toBeGreaterThan(0);
    expect(statSync(src.input).size).toBeLessThan(statSync(finished).size);
    expect(src.start! + src.offsetSec).toBeCloseTo(10, 0);
    expect(existsSync(src.input)).toBe(true);
    src.cleanup();
    expect(existsSync(src.input)).toBe(false);
    const r = await call("contact_sheet", { sessionId: "live-done", count: 4, returnImage: false });
    expect(r.isError, r.text).toBe(false);
    expect((r.data.window as { start: number }).start).toBeCloseTo(10, 0);
    expect(r.data.live).toMatchObject({ sessionId: "live-done" });
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("screencast-live-"))).toEqual([]);
  });

  it("keeps explicit start/end, notes a resumed part, and reads finished or unknown sessions plainly", async () => {
    const { getStore } = await import("../context.js");
    const store = getStore();
    const src = await lookSource(store, { sessionId: "live-done", start: 2, end: 4 });
    expect([src.start! + src.offsetSec, src.end! + src.offsetSec]).toEqual([2, 4]);
    const late = await lookSource(store, { sessionId: "live-done", start: 24, end: 26 });
    expect(late.offsetSec).toBeGreaterThan(20);
    expect(late.start! + late.offsetSec).toBeCloseTo(24, 3);
    late.cleanup();
    // The whole recording when the caller needs it (a poster, explicit timestamps).
    const whole = await lookSource(store, { sessionId: "live-done" }, { whole: true });
    expect(whole.offsetSec).toBe(0);
    whole.cleanup();
    src.cleanup();
    store.create(base({ id: "live-resumed", segments: { parts: [{ path: "p1.mp4", startMs: 1, durationSec: 2 }], current: { path: finished, startMs: 5 } } as never }));
    const resumed = await lookSource(store, { sessionId: "live-resumed" });
    expect(resumed.live?.note).toMatch(/since the last resume/);
    resumed.cleanup();
    store.create(base({ id: "live-stopped", status: "stopped", outputPath: finished }));
    const stopped = await lookSource(store, { sessionId: "live-stopped" });
    expect(stopped).toMatchObject({ input: finished });
    expect(stopped.live).toBeUndefined();
    await expect(lookSource(store, { sessionId: "nope" })).rejects.toThrow('No session with id "nope".');
  });

  it("refuses a copy with no readable video yet, and leaves no temp folder", async () => {
    const { getStore } = await import("../context.js");
    const empty = join(home, "header-only.mp4");
    writeFileSync(empty, Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"));
    getStore().create(base({ id: "live-unreadable", outputPath: empty }));
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("screencast-live-"));
    await expect(lookSource(getStore(), { sessionId: "live-unreadable" })).rejects.toThrow("no readable video yet");
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("screencast-live-"))).toEqual(before);
  });

  it("gives a poster and explicit timestamps no default window", async () => {
    const poster = await call("contact_sheet", { sessionId: "live-done", poster: true, returnImage: false });
    expect(poster.isError, poster.text).toBe(false);
    expect(poster.data.warnings).toBeUndefined();
    const at = await call("sample_frames", { sessionId: "live-done", timestamps: [1, 2], returnImages: false });
    expect(at.isError, at.text).toBe(false);
    expect(at.data.window).toBeUndefined();
    expect(at.data.frameCount).toBe(2);
  });

  it("reads a session's files only inside the allowed folders, as it would an input", async () => {
    const { getStore } = await import("../context.js");
    const away = mkdtempSync(join(tmpdir(), "sc-live-away-"));
    const prev = process.env.SCREENCAST_ALLOWED_DIRS;
    process.env.SCREENCAST_ALLOWED_DIRS = home;
    try {
      const outside = join(away, "elsewhere.mp4");
      writeFileSync(outside, "x");
      const store = getStore();
      store.create(base({ id: "away-live", outputPath: outside, segments: { parts: [], current: { path: outside, startMs: 1 } } as never }));
      store.create(base({ id: "away-done", status: "stopped", outputPath: outside }));
      await expect(lookSource(store, { sessionId: "away-live" })).rejects.toThrow(/outside the allowed directories/);
      await expect(lookSource(store, { sessionId: "away-done" })).rejects.toThrow(/outside the allowed directories/);
      expect(() => liveEvents(base({ events: { path: "x", keys: "masked", raw: join(away, "x.raw"), frame: { x: 0, y: 0, w: 1, h: 1 } } }))).toThrow(/outside the allowed directories/);
      const composed = await call("compose", { inputs: [{ sessionId: "away-done" }, { path: finished }] });
      expect(composed.text).toMatch(/is outside the allowed directories/);
    } finally {
      if (prev === undefined) delete process.env.SCREENCAST_ALLOWED_DIRS;
      else process.env.SCREENCAST_ALLOWED_DIRS = prev;
      rmSync(away, { recursive: true, force: true });
    }
  });

  it("refuses a replay session, one that wrote nothing yet, and both input and sessionId", async () => {
    expect((await call("contact_sheet", { sessionId: "live-replay" })).text).toContain("save_replay");
    expect((await call("sample_frames", { sessionId: "live-empty", fps: 1 })).text).toContain("has written nothing yet");
    expect((await call("contact_sheet", { sessionId: "live-done", input: finished })).text).toContain("exactly one of");
  });

  it("read_events reads a running session's log so far, and says it is live", async () => {
    const { getStore } = await import("../context.js");
    const raw = join(home, "tool.events.raw");
    writeFileSync(raw, "1500.0,down,300,250,left\n1600.0,up,300,250,left\n");
    getStore().create(base({ id: "live-ev", videoStartMs: 1_000, events: { path: join(home, "tool.events.jsonl"), keys: "masked", raw, frame: { x: 100, y: 50, w: 640, h: 360 } } }));
    const r = await call("read_events", { sessionId: "live-ev", types: ["down"] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ live: true, total: 2, matched: 1 });
    getStore().create(base({ id: "live-noev" }));
    expect((await call("read_events", { sessionId: "live-noev" })).text).toContain("recording without an event log");
  });

  it("reads frames and a sheet from a file ffmpeg is still appending to", async () => {
    // Big enough frames that ffmpeg's write buffer flushes within a second, as a screen capture's do.
    writer = spawn(FFMPEG, ["-v", "error", "-y", "-re", "-f", "lavfi", "-i", "testsrc2=s=640x480:r=30", "-t", "30", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", ...FRAGMENTED_MP4, growing], { stdio: "ignore" });
    // Wait until the written prefix holds over a second of video, with a deadline.
    const { probeMedia } = await import("../utils/ffmpeg.js");
    for (const deadline = Date.now() + 20_000; ; ) {
      const d = existsSync(growing) ? await probeMedia(growing).then((i) => i.durationSec ?? 0, () => 0) : 0;
      if (d > 1.5) break;
      if (Date.now() > deadline) throw new Error("the writer produced no readable second in 20 s");
      await new Promise((r) => setTimeout(r, 250));
    }
    const sheet = await call("contact_sheet", { sessionId: "live-grow", count: 4, returnImage: false });
    expect(sheet.isError, sheet.text).toBe(false);
    const recorded = (sheet.data.live as { recordedSec: number }).recordedSec;
    expect(recorded).toBeGreaterThan(1);
    expect(recorded).toBeLessThan(10);
    const frames = await call("sample_frames", { sessionId: "live-grow", fps: 1, returnImages: false });
    expect(frames.isError, frames.text).toBe(false);
    expect(frames.data.frameCount as number).toBeGreaterThanOrEqual(1);
    expect(frames.data.live).toMatchObject({ sessionId: "live-grow" });
    // Still recording: the writer was not disturbed.
    expect(writer.exitCode).toBeNull();
  });
});
