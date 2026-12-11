/**
 * Looking at a recording while it runs (#527): which file part is read, the
 * default window, refusals, the live event log, and contact_sheet,
 * sample_frames and read_events on a fragmented mp4 that ffmpeg is still
 * writing. The "recording" is a synthetic ffmpeg source, never the screen.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    getStore().create(base({ id: "live-replay", outputPath: finished, replay: { dir: home } as never }));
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
    expect(src.start).toBeCloseTo(10, 0);
    expect(existsSync(src.input)).toBe(true);
    src.cleanup();
    expect(existsSync(src.input)).toBe(false);
    const r = await call("contact_sheet", { sessionId: "live-done", count: 4, returnImage: false });
    expect(r.isError, r.text).toBe(false);
    expect((r.data.window as { start: number }).start).toBeCloseTo(10, 0);
    expect(r.data.live).toMatchObject({ sessionId: "live-done" });
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("screencast-live-"))).toEqual([]);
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
    await new Promise((r) => setTimeout(r, 4_000));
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
