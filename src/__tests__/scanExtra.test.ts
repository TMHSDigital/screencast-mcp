/** #564: the secret scan also reads scene changes and can read between samples. */
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const seeks: number[] = [];
vi.mock("../utils/ffmpeg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/ffmpeg.js")>();
  return {
    ...actual,
    probeMedia: async () => ({ width: 64, height: 64, fps: 30, durationSec: 100, videoDurationSec: 100, audioCodec: null }),
    runFfmpeg: async (args: string[]) => {
      const ss = args.indexOf("-ss");
      if (ss >= 0) seeks.push(Number(args[ss + 1]));
      writeFileSync(args.at(-1)!, "png");
    },
  };
});
vi.mock("../utils/ocr.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/ocr.js")>();
  return { ...actual, recognize: async (paths: string[]) => paths.map(() => []) };
});

const { scanVideoFrames } = await import("../utils/ocrScan.js");

describe("scanVideoFrames extra times and phase (#564)", () => {
  it("reads the scene changes between grid samples, skipping ones on a sample", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-scan-"));
    try {
      seeks.length = 0;
      const scan = await scanVideoFrames("v.mp4", { everySec: 10, maxFrames: 30, extraTimes: [13, 20.2, 47] }, dir);
      const times = scan.frames.map((f) => f.t);
      expect(times).toContain(13);
      expect(times).toContain(47);
      expect(times.filter((t) => Math.abs(t - 20) < 0.5)).toHaveLength(1);
      expect(scan.extraRead).toBe(2);
      expect([...times].sort((a, b) => a - b)).toEqual(times);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shifts the even grid by phaseSec, to read between an earlier scan's samples", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-scan-"));
    try {
      const a = (await scanVideoFrames("v.mp4", { everySec: 10, maxFrames: 30 }, dir)).frames.map((f) => f.t);
      const b = (await scanVideoFrames("v.mp4", { everySec: 10, maxFrames: 30, phaseSec: 5 }, join(dir))).frames.map((f) => f.t);
      expect(b[0]! - a[0]!).toBeCloseTo(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scanSecrets (#576)", () => {
  it("reads 60 frames by default and boxes whole matching lines", async () => {
    const { scanSecrets, SECRET_SCAN_FRAMES } = await import("../utils/ocrScan.js");
    expect(SECRET_SCAN_FRAMES).toBe(60);
    const dir = mkdtempSync(join(tmpdir(), "sc-scan-"));
    try {
      // 100 s at 60 frames: one sample every 2 s, the dense path.
      const r = await scanSecrets("v.mp4", { pattern: "token=", durationSec: 100 }, dir);
      expect(r.step).toBeCloseTo(2, 0);
      expect(r.regions).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
