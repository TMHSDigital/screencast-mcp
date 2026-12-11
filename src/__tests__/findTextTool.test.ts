/**
 * find_text's handler (#530): the whole-clip secret scan and the single-frame
 * path, with OCR and ffmpeg mocked so it runs on every platform. Matching and
 * redaction windows are the real scanMatches/findMatches.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { OcrLine } from "../utils/ocr.js";
import type { ScannedFrame, VideoScan } from "../utils/ocrScan.js";

const runFfmpeg = vi.hoisted(() => vi.fn(async () => undefined));
const readFrames = vi.hoisted(() => vi.fn());
const scanVideoFrames = vi.hoisted(() => vi.fn());
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  runFfmpeg,
}));
vi.mock("../utils/ocrScan.js", async (orig) => ({ ...(await orig<typeof import("../utils/ocrScan.js")>()), readFrames, scanVideoFrames }));
vi.mock("../utils/images.js", async (orig) => ({
  ...(await orig<typeof import("../utils/images.js")>()),
  encodeInlineImages: async () => ({ images: [{ type: "image", data: "AA==", mimeType: "image/png" }] }),
}));

const captureStill = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../utils/still.js", () => ({ captureStill }));
vi.mock("../utils/resolveTarget.js", async (orig) => ({
  ...(await orig<typeof import("../utils/resolveTarget.js")>()),
  prepareWithConsent: async () => ({
    resolved: { target: { kind: "region", x: 100, y: 50, w: 640, h: 360 }, monitors: [] },
    backend: "gdigrab",
  }),
  holdPin: async () => null,
  minimizeRestored: async () => undefined,
  captureReport: () => ({}),
}));

const { register } = await import("../tools/findText.js");

const dir = mkdtempSync(join(tmpdir(), "sc-findtext-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const video = join(dir, "clip.mp4");
const image = join(dir, "shot.png");
writeFileSync(video, "");
writeFileSync(image, "");

const line = (text: string, x = 10): OcrLine => ({ text, x, y: 10, width: 100, height: 20, words: [{ text, x, y: 10, width: 100, height: 20 }] });
const frame = (t: number, texts: string[]): ScannedFrame => ({ t, path: join(dir, `f${t}.png`), width: 640, height: 360, lines: texts.map((s) => line(s)) });
const scan = (frames: ScannedFrame[], over: Partial<VideoScan> = {}): VideoScan => ({ frames, step: 2, end: 6, clamped: false, ...over });

/** The parts of a find_text result these tests read. */
interface FindResult {
  text: string;
  lines: unknown[];
  linesTruncated?: number;
  matchCount?: number;
  matches?: Array<{ t: number }>;
  redactRegions?: Array<{ start: number; end: number }>;
  scan?: { everySec: number; framesScanned: number; note?: string };
  origin?: { x: number; y: number };
  screenshotPath?: string;
  input?: string;
}

async function call(args: Record<string, unknown>) {
  const server = new McpServer({ name: "t", version: "0" });
  register(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(a);
  try {
    const res = await client.callTool({ name: "find_text", arguments: args });
    const content = res.content as Array<{ type: string; text?: string }>;
    const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { isError: res.isError === true, text, json: res.isError ? null : (JSON.parse(text) as FindResult), images: content.filter((c) => c.type === "image").length };
  } finally {
    await client.close();
  }
}

beforeEach(() => {
  runFfmpeg.mockClear();
  readFrames.mockReset();
  scanVideoFrames.mockReset();
});

describe("find_text arguments", () => {
  it("takes exactly one of target and input", async () => {
    expect((await call({})).text).toMatch(/exactly one of: target .* or input/);
    expect((await call({ target: "full", input: video })).text).toMatch(/exactly one of/);
  });

  it("scans only a video file", async () => {
    expect((await call({ target: "full", scanEverySec: 1 })).text).toMatch(/scanEverySec reads a video file: pass input, not target/);
    expect((await call({ input: image, scanEverySec: 1 })).text).toMatch(/an image has one frame/);
    expect(scanVideoFrames).not.toHaveBeenCalled();
  });
});

describe("find_text whole-clip scan (#204)", () => {
  it("fails clearly when no frame could be read", async () => {
    scanVideoFrames.mockResolvedValue(scan([]));
    expect((await call({ input: video, scanEverySec: 2, query: "x" })).text).toMatch(/Could not read any frames/);
  });

  it("reports matches with times and redaction windows from the previous to the next sample", async () => {
    scanVideoFrames.mockResolvedValue(scan([frame(0, ["token-abc123 first"]), frame(2, ["nothing here"]), frame(4, ["token-abc123 last"])]));
    const r = await call({ input: video, scanEverySec: 2, query: "token-abc123", redact: true });
    expect(r.isError).toBe(false);
    expect(r.json!.matchCount).toBe(2);
    expect(r.json!.matches!.map((m) => m.t)).toEqual([0, 4]);
    const regions = r.json!.redactRegions!;
    expect(regions).toHaveLength(2);
    // First sample: clamped at 0; last: clamped at the clip's end.
    expect(regions[0]!.start).toBe(0);
    expect(regions[0]!.end).toBeGreaterThan(0);
    expect(regions[1]!.start).toBeLessThan(4);
    expect(regions[1]!.end).toBeLessThanOrEqual(6);
    // A query returns the first match outlined.
    expect(r.images).toBe(1);
    expect(r.json!.scan).toMatchObject({ everySec: 2, framesScanned: 3 });
    expect(r.json!.scan!.note).toBeUndefined();
  });

  it("says when the step was widened to fit maxFrames, and leaves out redactRegions unless asked", async () => {
    scanVideoFrames.mockResolvedValue(scan([frame(0, ["secret one"]), frame(5, ["secret two"])], { step: 5, end: 10, clamped: true }));
    const r = await call({ input: video, scanEverySec: 1, maxFrames: 2, query: "secret" });
    expect(scanVideoFrames.mock.calls[0]![1]).toMatchObject({ everySec: 1, maxFrames: 2 });
    expect(r.json!.scan!.note).toMatch(/Widened from 1 s to fit maxFrames 2/);
    expect(r.json!.redactRegions).toBeUndefined();
  });

  it("without a query returns every distinct line once and no image", async () => {
    scanVideoFrames.mockResolvedValue(scan([frame(0, ["alpha", "beta"]), frame(2, ["beta", "gamma"])]));
    const r = await call({ input: video, scanEverySec: 2 });
    expect(r.json!.text.split("\n")).toEqual(["alpha", "beta", "gamma"]);
    expect(r.json!.matches).toBeUndefined();
    expect(r.images).toBe(0);
  });

  it("matches a regular expression with regex: true", async () => {
    scanVideoFrames.mockResolvedValue(scan([frame(0, ["key ghp_abcdefghij"]), frame(2, ["plain text"])]));
    const r = await call({ input: video, scanEverySec: 2, query: "ghp_[a-z]+", regex: true });
    expect(r.json!.matchCount).toBe(1);
    expect(r.json!.matches![0]!.t).toBe(0);
  });
});

describe("find_text on one frame", () => {
  it("outlines matches by default only with a query, and returnImage overrides it", async () => {
    readFrames.mockResolvedValue([{ lines: [line("Save changes"), line("Cancel", 200)], width: 800, height: 600 }]);
    const noQuery = await call({ input: image });
    expect(noQuery.images).toBe(0);
    expect(noQuery.json!.text).toBe("Save changes\nCancel");
    const withQuery = await call({ input: image, query: "cancel", redact: true });
    expect(withQuery.images).toBe(1);
    expect(withQuery.json!.matchCount).toBe(1);
    expect(withQuery.json!.redactRegions).toHaveLength(1);
    const suppressed = await call({ input: image, query: "cancel", returnImage: false });
    expect(suppressed.images).toBe(0);
  });

  it("seeks a video to timestamp and reports when the line list is truncated", async () => {
    readFrames.mockResolvedValue([{ lines: Array.from({ length: 305 }, (_, i) => line(`line ${i}`)), width: 800, height: 600 }]);
    const r = await call({ input: video, timestamp: 3.5 });
    const args = (runFfmpeg.mock.calls[0] as unknown as [string[]])[0];
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2)).toEqual(["-ss", "3.5"]);
    expect(r.json!.lines).toHaveLength(300);
    expect(r.json!.linesTruncated).toBe(5);
  });

  it("fails clearly when the frame could not be read", async () => {
    readFrames.mockResolvedValue([]);
    expect((await call({ input: image })).text).toMatch(/Could not read the frame/);
  });
});

describe("find_text on a live target", () => {
  it("captures once, reports where the image sits on the desktop, and keeps the capture only when asked", async () => {
    readFrames.mockResolvedValue([{ lines: [line("Error: disk full")], width: 640, height: 360 }]);
    const r = await call({ target: "region:100,50,640,360", query: "disk full" });
    expect(captureStill).toHaveBeenCalledTimes(1);
    expect(r.json!.origin).toEqual({ x: 100, y: 50 });
    expect(r.json!.screenshotPath).toBeUndefined();
    expect(r.json!.input).toBeUndefined();
    const kept = await call({ target: "region:100,50,640,360", keep: true });
    expect(kept.json!.screenshotPath).toMatch(/ocr-.*\.png$/);
  });
});
