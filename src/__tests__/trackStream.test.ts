/** #474: motion tracking streams frames and shares a decode between regions. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: string[][] = [];
/** Frames a fake decode emits: a patch moving 8 px right per frame. */
let emit: (args: string[], onFrame: (f: Buffer) => void) => number = () => 0;

vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  runFfmpegFrames: async (args: string[], _bytes: number, onFrame: (f: Buffer) => void) => {
    calls.push(args);
    return emit(args, onFrame);
  },
}));

import { decodeGroups, RegionTracker, TRACK_FPS, trackRegion, trackRegions, trackWindow } from "../utils/track.js";

const W = 480;
const H = 270;

function frame(x: number, y: number, seed: number): Buffer {
  const f = Buffer.alloc(W * H);
  let s = seed;
  for (let i = 0; i < f.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    f[i] = 40 + (s % 30);
  }
  for (let j = 0; j < 20; j++) for (let i = 0; i < 32; i++) f[(y + j) * W + x + i] = (i + j) % 3 === 0 ? 250 : 120;
  return f;
}

/** Seconds since the decode's -ss, for each frame it sends. */
const seekOf = (args: string[]) => Number(args[args.indexOf("-ss") + 1]);
const lengthOf = (args: string[]) => Number(args[args.indexOf("-t") + 1]);

beforeEach(() => {
  calls.length = 0;
  emit = (args, onFrame) => {
    const n = Math.round(lengthOf(args) * TRACK_FPS);
    for (let k = 0; k < n; k++) {
      const t = seekOf(args) + k / TRACK_FPS;
      onFrame(frame(Math.min(W - 40, 20 + Math.round(t * 10) * 8), 100, k + 1));
    }
    return n;
  };
});

describe("RegionTracker", () => {
  it("gives the same path fed one frame at a time as trackRegion over the array", () => {
    const frames = Array.from({ length: 8 }, (_, k) => ({ t: k / 10, data: frame(20 + 8 * k, 100, k + 1) }));
    const tracker = new RegionTracker(W, H, { x: 20, y: 100, w: 32, h: 20 });
    for (const f of frames) tracker.push(f.t, f.data);
    expect(tracker.points).toEqual(trackRegion(frames, W, H, { x: 20, y: 100, w: 32, h: 20 }));
    expect(tracker.points.at(-1)).toMatchObject({ x: 76, y: 100 });
  });
});

describe("decode windows", () => {
  it("caps a window at MAX_TRACK_SEC and never leaves it empty", () => {
    expect(trackWindow({ x: 0, y: 0, width: 1, height: 1 }, 2000)).toEqual({ start: 0, end: 600 });
    expect(trackWindow({ x: 0, y: 0, width: 1, height: 1, start: 5, end: 5 }, 10)).toEqual({ start: 5, end: 5.1 });
  });
  it("merges overlapping windows and keeps disjoint ones apart", () => {
    expect(
      decodeGroups([
        { index: 0, start: 0, end: 10 },
        { index: 2, start: 30, end: 40 },
        { index: 1, start: 5, end: 12 },
      ]),
    ).toEqual([
      { start: 0, end: 12, members: [0, 1] },
      { start: 30, end: 40, members: [2] },
    ]);
  });
});

describe("trackRegions", () => {
  const src = { width: 480, height: 270, durationSec: 1 };
  it("decodes overlapping regions once and tracks each over its own window", async () => {
    const paths = await trackRegions(
      "in.mp4",
      [
        { x: 20, y: 100, width: 32, height: 20, track: "motion" },
        { x: 0, y: 0, width: 10, height: 10 },
        { x: 52, y: 100, width: 32, height: 20, start: 0.4, end: 0.8, track: "motion" },
      ],
      src,
    );
    expect(calls).toHaveLength(1);
    expect(seekOf(calls[0]!)).toBe(0);
    expect(paths[1]).toBeNull();
    // The first region follows the patch to the end of the clip.
    expect(paths[0]!.at(-1)).toMatchObject({ t: 0.9, x: 92, y: 100 });
    // The second starts where it was given and stops before 0.8 s.
    expect(paths[2]![0]).toMatchObject({ t: 0.4, x: 52, y: 100 });
    expect(paths[2]!.at(-1)!.t).toBe(0.7);
  });
  it("decodes disjoint windows separately", async () => {
    await trackRegions(
      "in.mp4",
      [
        { x: 20, y: 100, width: 32, height: 20, start: 0, end: 0.3, track: "motion" },
        { x: 20, y: 100, width: 32, height: 20, start: 0.6, end: 0.9, track: "motion" },
      ],
      src,
    );
    expect(calls.map(seekOf)).toEqual([0, 0.6]);
  });
});
