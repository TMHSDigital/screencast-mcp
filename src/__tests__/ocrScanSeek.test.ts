/**
 * Sparse OCR scans seek per sample instead of decoding the whole video with
 * an fps filter (#391), and the pipeline secret scan covers only what the
 * leading trims keep. ffmpeg, ffprobe and the OCR engine are faked.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const ffmpegCalls: string[][] = [];
let duration = 3600;

vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  probeMedia: async (path: string) =>
    path.endsWith(".png")
      ? { width: 320, height: 240, durationSec: null, videoDurationSec: null }
      : { width: 320, height: 240, durationSec: duration, videoDurationSec: duration },
  runFfmpeg: async (args: string[]) => {
    ffmpegCalls.push(args);
    // Write every output the call names, so the scan finds its frames.
    const outs = args.filter((a) => a.endsWith(".png") && !a.includes("%"));
    for (const o of outs) if (args.indexOf(o) !== args.indexOf("-i") + 1) writeFileSync(o, "");
    const pattern = args.find((a) => a.includes("%05d"));
    if (pattern) for (let i = 1; i <= 3; i++) writeFileSync(pattern.replace("%05d", String(i).padStart(5, "0")), "");
  },
}));
vi.mock("../utils/ocr.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ocr.js")>()),
  recognize: async (passes: string[]) => passes.map(() => []),
}));

const { scanVideoFrames, seekTimes, SEEK_MIN_STEP_SEC } = await import("../utils/ocrScan.js");
const { trimWindow } = await import("../utils/pipelineRun.js");

const dirs: string[] = [];
const work = () => {
  const d = mkdtempSync(join(tmpdir(), "sc-scan-"));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  ffmpegCalls.length = 0;
  duration = 3600;
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Calls that sample the video (not the per-frame OCR passes). */
const samples = () => ffmpegCalls.filter((a) => !a.includes("-filter_complex"));

describe("seekTimes (#391)", () => {
  it("steps from 0 while inside the length, capped at maxFrames", () => {
    expect(seekTimes(20, 5, 30)).toEqual([0, 5, 10, 15]);
    expect(seekTimes(3600, 120, 30)).toHaveLength(30);
    expect(seekTimes(3600, 120, 30).at(-1)).toBe(3480);
    expect(seekTimes(2, 5, 30)).toEqual([0]);
  });
});

describe("scanVideoFrames (#391)", () => {
  it("seeks once per sample on a long video instead of an fps filter", async () => {
    const scan = await scanVideoFrames("long.mp4", { everySec: 120, maxFrames: 30 }, work());
    const calls = samples();
    expect(calls).toHaveLength(30);
    for (const a of calls) {
      expect(a.indexOf("-ss")).toBeLessThan(a.indexOf("-i"));
      expect(a.join(" ")).not.toMatch(/fps=/);
    }
    expect(calls.map((a) => Number(a[a.indexOf("-ss") + 1])).slice(0, 3)).toEqual([0, 120, 240]);
    expect(scan.frames.map((f) => f.t).slice(0, 3)).toEqual([0, 120, 240]);
    expect(scan.step).toBe(120);
    expect(scan.end).toBe(3600);
  });

  it("seeks from the range start, with times relative to it", async () => {
    const scan = await scanVideoFrames("long.mp4", { everySec: 10, maxFrames: 30, range: { start: 100, duration: 30 } }, work());
    expect(samples().map((a) => Number(a[a.indexOf("-ss") + 1]))).toEqual([100, 110, 120]);
    expect(scan.frames.map((f) => f.t)).toEqual([0, 10, 20]);
    expect(scan.end).toBe(30);
  });

  it(`keeps one fps-filter pass for dense sampling (under ${SEEK_MIN_STEP_SEC} s)`, async () => {
    duration = 3;
    const scan = await scanVideoFrames("short.mp4", { everySec: 1, maxFrames: 30 }, work());
    const calls = samples();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.join(" ")).toMatch(/fps=1/);
    expect(scan.frames.map((f) => f.t)).toEqual([0, 1, 2]);
  });
});

describe("trimWindow (#391)", () => {
  it("is the whole source without trims", () => {
    expect(trimWindow([{ op: "scale", width: 640 }], 3600)).toEqual({ start: 0, duration: 3600 });
  });
  it("follows start/end, start/duration and nested trims", () => {
    expect(trimWindow([{ op: "trim", start: 0, end: 30 }], 3600)).toEqual({ start: 0, duration: 30 });
    expect(trimWindow([{ op: "trim", start: 60, duration: 10 }], 3600)).toEqual({ start: 60, duration: 10 });
    expect(
      trimWindow([{ op: "trim", start: 60 }, { op: "scale", width: 640 }, { op: "trim", start: 5, end: 20 }], 3600),
    ).toEqual({ start: 65, duration: 15 });
  });
  it("clips an end past the source", () => {
    expect(trimWindow([{ op: "trim", start: 10, end: 99 }], 30)).toEqual({ start: 10, duration: 20 });
  });
});
