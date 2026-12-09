/** #427: motion-tracked redaction. */
import { describe, it, expect } from "vitest";
import { maxGrow, pathExpr, simplifyPath, trackRegion } from "../utils/track.js";
import { buildRedactArgs } from "../utils/redact.js";

const W = 120;
const H = 80;

/** A noisy background with a patterned 16x10 patch at (x, y), or none. */
function frame(x: number | null, y: number, seed = 7): Uint8Array {
  const f = new Uint8Array(W * H);
  let s = seed;
  for (let i = 0; i < f.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    f[i] = 40 + (s % 30);
  }
  if (x !== null) {
    for (let j = 0; j < 10; j++) for (let i = 0; i < 16; i++) f[(y + j) * W + x + i] = (i + j) % 3 === 0 ? 250 : 120;
  }
  return f;
}

describe("trackRegion", () => {
  it("follows a patch moving across the frame", () => {
    const frames = Array.from({ length: 10 }, (_, k) => ({ t: k / 10, data: frame(10 + 6 * k, 20 + 2 * k, k + 1) }));
    const path = trackRegion(frames, W, H, { x: 10, y: 20, w: 16, h: 10 });
    expect(path).toHaveLength(10);
    expect(path.at(-1)).toMatchObject({ x: 64, y: 38 });
    expect(path.every((p) => !p.grow)).toBe(true);
  });
  it("holds and grows when the patch is gone", () => {
    const frames = [{ t: 0, data: frame(30, 30) }, { t: 0.1, data: frame(null, 0, 3) }, { t: 0.2, data: frame(null, 0, 4) }];
    const path = trackRegion(frames, W, H, { x: 30, y: 30, w: 16, h: 10 });
    expect(path[1]).toMatchObject({ x: 30, y: 30, grow: 4 });
    expect(path[2]!.grow).toBe(8);
    expect(maxGrow(path)).toBe(8);
  });
});

describe("paths", () => {
  it("keeps only the points a straight line cannot place", () => {
    const line = Array.from({ length: 11 }, (_, k) => ({ t: k, x: 10 * k, y: 5 }));
    expect(simplifyPath(line)).toHaveLength(2);
    const bend = [...line.slice(0, 6), { t: 6, x: 50, y: 5 }, { t: 7, x: 50, y: 5 }];
    expect(simplifyPath(bend).map((p) => p.t)).toEqual([0, 5, 7]);
  });
  it("writes a clamped piecewise-linear expression", () => {
    expect(pathExpr([{ t: 0, x: 10, y: 0 }, { t: 2, x: 50, y: 0 }], "x", 0, 100, -4)).toBe("clip(6+40*clip((t-0)/2,0,1),0,100)");
  });
  it("moves the box along the path, grown by the pad and any loss", () => {
    const args = buildRedactArgs(
      "in.mp4",
      "o.mp4",
      [{ x: 10, y: 20, width: 30, height: 10, path: [{ t: 0, x: 10, y: 20 }, { t: 1, x: 60, y: 20, grow: 3 }] }],
      { pad: 2 },
      { width: 200, height: 100 },
    );
    const g0 = args[args.indexOf("-filter_complex") + 1]!;
    expect(g0).toContain("color=c=black:s=40x20[p0]");
    expect(g0).toContain("overlay=x='clip(5+50*clip((t-0)/1,0,1),0,160)':y='clip(15,0,80)':eval=frame:shortest=1");
    const blur = buildRedactArgs("in.mp4", "o.mp4", [{ x: 10, y: 20, width: 30, height: 10, path: [{ t: 0, x: 10, y: 20 }] }], { style: "blur" }, { width: 200, height: 100 });
    const g = blur[blur.indexOf("-filter_complex") + 1]!;
    expect(g).toContain("crop=w=30:h=10:x='clip(10,0,170)'");
    expect(g).toContain("overlay=x='clip(10,0,170)':y='clip(20,0,90)':eval=frame");
  });
});
