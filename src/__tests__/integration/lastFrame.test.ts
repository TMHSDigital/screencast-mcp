/**
 * #608/#609: scene frames come back as the frame that changed (not the next
 * one, and not "past the end" on the last frame), and contact-sheet tiles and
 * sparse samples stay inside the video when the audio runs longer.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg, runFfmpegBuffer } from "../../utils/ffmpeg.js";
import { writeMarkers } from "../../utils/chapters.js";
import { writeFileSync } from "node:fs";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);

const home = mkdtempSync(join(tmpdir(), "sc-lastframe-it-"));
process.env.SCREENCAST_HOME = home;
const p = (name: string) => join(home, name);

/** Mean gray level of an image file. */
const gray = async (f: string) => {
  const b = await runFfmpegBuffer(["-v", "error", "-i", f, "-frames:v", "1", "-vf", "scale=16:16,format=gray", "-f", "rawvideo", "-"]);
  return b.reduce((s, v) => s + v, 0) / b.length;
};
/** 2 s of white at 30 fps with one black frame at index `n`. */
const oneBlack = (out: string, n: number) =>
  runFfmpeg([
    "-y", "-f", "lavfi", "-i", "color=white:s=64x64:r=30:d=2",
    "-vf", `drawbox=t=fill:c=black:enable='eq(n,${n})'`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "1", out,
  ]);

describe.skipIf(!AVAILABLE)("frames at and after the last frame", { timeout: 180_000 }, () => {
  let client: Client;

  beforeAll(async () => {
    const { createServer } = await import("../../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    client = new Client({ name: "lastframe-it", version: "0.0.0" });
    await client.connect(clientSide);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (res.isError) throw new Error(text);
    return JSON.parse(text) as Record<string, unknown>;
  }

  it("scene mode returns the changed frame itself, also on the last frame (#608)", async () => {
    for (const n of [32, 59]) {
      const v = p(`black${n}.mp4`);
      await oneBlack(v, n);
      const r = await call("sample_frames", { input: v, mode: "scenes", returnImages: false });
      expect(r.skippedTimestamps).toBeUndefined();
      const frames = r.frames as string[];
      expect(frames.length).toBeGreaterThanOrEqual(2);
      expect(await gray(frames[1]!), `black frame ${n}`).toBeLessThan(60);
    }
  });

  it("contact sheet and sparse samples stay inside a video shorter than its audio (#609)", async () => {
    const v = p("longaudio.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=30:d=2", "-f", "lavfi", "-i", "sine=f=440:d=4:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", v,
    ]);
    const sheet = await call("contact_sheet", { input: v, count: 4, returnImage: false });
    expect(sheet.warnings).toBeUndefined();
    for (const t of sheet.frameTimes as number[]) expect(t).toBeLessThan(2);
    const sampled = await call("sample_frames", { input: v, fps: 1, returnImages: false });
    expect(sampled.skippedTimestamps).toBeUndefined();
    expect(sampled.frameCount).toBe(2);
  });

  it("screen_diff compares two moments of one video (#561)", async () => {
    const v = p("diffmoments.mp4");
    await oneBlack(v, 32);
    const same = await call("screen_diff", { a: v, aAt: 0.2, bAt: 0.5, returnImage: false });
    expect(same).toMatchObject({ identical: true, aAt: 0.2, bAt: 0.5 });
    const changed = await call("screen_diff", { a: v, aAt: 0.5, bAt: 32 / 30, returnImage: false });
    expect(changed.identical).toBe(false);
    await expect(call("screen_diff", { a: v })).rejects.toThrow(/give aAt and\/or bAt/);
  });

  it("sample_frames, contact_sheet and read_events look around a marker (#590)", async () => {
    const v = p("marked590.mp4");
    await oneBlack(v, 32);
    writeMarkers(v, [{ t: 1.2, label: "Checkout failed" }]);
    const frames = await call("sample_frames", { input: v, marker: "checkout failed", before: 0.4, after: 0.4, fps: 5, returnImages: false });
    expect(frames.window).toEqual({ start: 0.8, end: 1.6 });
    const sheet = await call("contact_sheet", { input: v, marker: "Checkout failed", before: 0.5, after: 0.5, count: 2, returnImage: false });
    expect(sheet.window).toEqual({ start: 0.7, end: 1.7 });
    await expect(call("sample_frames", { input: v, marker: "nope", fps: 1, returnImages: false })).rejects.toThrow(/No marker "nope"\. Markers: "Checkout failed"/);
    await expect(call("contact_sheet", { input: v, marker: "Checkout failed", start: 1, returnImage: false })).rejects.toThrow(/Give marker or start\/end/);
    writeFileSync(`${v}.events.jsonl`, ['{"t":0.5,"type":"down","x":1,"y":1}', '{"t":1.1,"type":"down","x":2,"y":2}', '{"t":1.9,"type":"down","x":3,"y":3}'].join("\n") + "\n");
    const ev = await call("read_events", { input: v, marker: "Checkout failed", before: 0.2, after: 0.2 });
    expect((ev.events as Array<{ t: number }>).map((e) => e.t)).toEqual([1.1]);
  });
});

