/** readFrames OCRs in batches and deletes each batch's pass files (#471). */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Pass files on disk when each recognize call starts. */
const onDisk: number[] = [];
const recognizeMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  probeMedia: async () => ({ width: 1920, height: 1080 }),
  // Write the pass files the args name, as ffmpeg would.
  runFfmpeg: async (args: string[]) => {
    for (const a of args) if (a.endsWith(".png") && a.includes("pass")) writeFileSync(a, "png");
  },
}));
vi.mock("../utils/ocr.js", async (orig) => ({ ...(await orig<typeof import("../utils/ocr.js")>()), recognize: recognizeMock }));

const { readFrames, ocrBatches, OCR_BATCH_FRAMES } = await import("../utils/ocrScan.js");

const work = mkdtempSync(join(tmpdir(), "sc-ocrbatch-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const passFiles = () => readdirSync(work).filter((f) => f.startsWith("pass"));

beforeEach(() => {
  onDisk.length = 0;
  recognizeMock.mockReset().mockImplementation(async (passes: string[]) => {
    onDisk.push(passFiles().length);
    // One line per pass, naming its file, so each frame's result is traceable.
    return passes.map((p) => [{ text: p.replace(/^.*pass(\d+)-\d+\.png$/, "frame $1"), x: 0, y: 0, width: 10, height: 10, words: [] }]);
  });
});

describe("ocrBatches", () => {
  it("splits frames into runs of at most the batch size", () => {
    expect(ocrBatches(0)).toEqual([]);
    expect(ocrBatches(3, 8)).toEqual([{ start: 0, end: 3 }]);
    expect(ocrBatches(17, 8)).toEqual([{ start: 0, end: 8 }, { start: 8, end: 16 }, { start: 16, end: 17 }]);
  });
});

describe("readFrames batching (#471)", () => {
  it("runs OCR once per batch, keeps only one batch's passes on disk, and returns frames in order", async () => {
    const n = OCR_BATCH_FRAMES * 2 + 3;
    const sources = Array.from({ length: n }, (_v, i) => join(work, `f${i}.png`));
    const frames = await readFrames(sources, work, undefined, { sameSize: true });
    expect(recognizeMock).toHaveBeenCalledTimes(3);
    // 1920x1080 has two passes per frame: never more than one batch's worth on disk.
    expect(Math.max(...onDisk)).toBe(OCR_BATCH_FRAMES * 2);
    expect(passFiles()).toEqual([]);
    expect(frames).toHaveLength(n);
    expect(frames.map((f) => f.lines[0]?.text)).toEqual(sources.map((_s, i) => `frame ${i}`));
  });

  it("deletes a batch's passes even when OCR fails", async () => {
    recognizeMock.mockRejectedValueOnce(new Error("OCR engine unavailable"));
    await expect(readFrames([join(work, "a.png"), join(work, "b.png")], work)).rejects.toThrow("OCR engine unavailable");
    expect(passFiles()).toEqual([]);
    expect(existsSync(work)).toBe(true);
  });
});
