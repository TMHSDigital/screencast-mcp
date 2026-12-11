/**
 * Frames between the last frame's start and the end of the video (#550): a
 * seek there writes nothing, so sample_frames, the contact_sheet thumbnail,
 * find_text and export_gif either use the last frame or say where the video
 * ends.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg } from "../utils/ffmpeg.js";
import { frameAt } from "../utils/media.js";

describe("frameAt", () => {
  const info = { videoDurationSec: 10, durationSec: 10, fps: 30 };
  it("moves a time after the last frame's start onto it, rounded down", () => {
    expect(frameAt(9.99, info)).toBe(9.966);
    expect(frameAt(5, info)).toBe(5);
    // At or past the end is left for the caller to refuse.
    expect(frameAt(10, info)).toBe(10);
    expect(frameAt(9.99, { ...info, videoDurationSec: null, durationSec: null })).toBe(9.99);
  });
});

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("grabs after the last frame's start (#550)", { timeout: 120_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "sc-lastframe-"));
  const src = join(home, "src.mp4");
  let client: Client;

  beforeAll(async () => {
    process.env.SCREENCAST_HOME = home;
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=10", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", src]);
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "lastframe-test", version: "0" });
    await client.connect(b);
  }, 60_000);
  afterAll(async () => {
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

  it("sample_frames returns the last frame for a time inside the video, and skips only past the end", async () => {
    const r = await call("sample_frames", { input: src, timestamps: [9.99, 10.5], returnImages: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.frameCount).toBe(1);
    expect(r.data.skippedTimestamps).toEqual([10.5]);
  });

  it("contact_sheet makes a thumbnail from the last frame", async () => {
    const r = await call("contact_sheet", { input: src, thumbnail: { at: 9.99, title: "End" }, returnImage: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.at).toBe(9.966);
  });

  it("find_text and export_gif name the video's end instead of failing in ffmpeg", async () => {
    const f = await call("find_text", { input: src, timestamp: 10 });
    expect(f.isError).toBe(true);
    expect(f.text).toContain("timestamp 10s is past the end of the 10s video.");
    const g = await call("export_gif", { input: src, start: 9.98 });
    expect(g.isError).toBe(true);
    expect(g.text).toMatch(/start 9\.98s leaves no frame: the 10s video's last frame starts at 9\.966s/);
  });
});
