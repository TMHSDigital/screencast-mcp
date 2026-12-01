/** #421: eased speed ramps, interpolated slow motion, and the fps step. */
import { describe, it, expect } from "vitest";
import { spanSaved, mapTime } from "../utils/timeline.js";
import { checkSpeedRanges, rangesSavedSec, speedRangeFilters } from "../utils/idle.js";
import { fpsFilter } from "../utils/effects.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { buildSpeedArgs } from "../utils/media.js";

const SRC = { width: 640, height: 360, fps: 30, durationSec: 20, hasAudio: true };
const plan = (steps: PipelineStep[]) => planPipeline("in.mp4", "out.mp4", steps, SRC);

/** The saved time by numeric integration of 1 - 1/rate. */
function integrate(start: number, end: number, factor: number, ease: number, tau: number): number {
  const L = end - start;
  const d = Math.min(ease, L / 2);
  const rate = (x: number) => (x < d ? 1 + ((factor - 1) * x) / d : x > L - d ? factor - ((factor - 1) * (x - (L - d))) / d : factor);
  const n = 20_000;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const x = ((i + 0.5) / n) * Math.min(tau, L);
    s += (1 - 1 / rate(x)) * (Math.min(tau, L) / n);
  }
  return s;
}

describe("spanSaved", () => {
  it("matches the linear case without ease, and a removed span in full", () => {
    expect(spanSaved({ start: 0, end: 4, factor: 4 }, 2)).toBeCloseTo(1.5, 9);
    expect(spanSaved({ start: 0, end: 4 }, 3)).toBe(3);
  });
  it("integrates eased ramps exactly", () => {
    for (const tau of [0.3, 1, 2.5, 5, 8]) {
      expect(spanSaved({ start: 2, end: 10, factor: 6, ease: 1.5 }, tau)).toBeCloseTo(integrate(2, 10, 6, 1.5, tau), 4);
    }
  });
  it("saves less with ease than without, and keeps the time map monotonic", () => {
    const sharp = { start: 2, end: 10, factor: 6 };
    const eased = { ...sharp, ease: 2 };
    expect(spanSaved(eased, 8)).toBeLessThan(spanSaved(sharp, 8));
    const ops = [{ op: "cut" as const, spans: [eased] }];
    let prev = -1;
    for (let t = 0; t <= 12; t += 0.05) {
      const v = mapTime(t, ops)!;
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }
  });
});

describe("eased ranges", () => {
  it("keeps ease through the range check and writes log terms into setpts", () => {
    const r = checkSpeedRanges([{ start: 2, end: 10, factor: 6, ease: 1 }], 20);
    expect(r[0]!.ease).toBe(1);
    const f = speedRangeFilters(r, 30);
    expect(f.video).toContain("log(1+5*clip(T-2,0,1))");
    expect(f.video).toContain("clip(T-3,0,6)");
    // The audio keeps the range's output length.
    const out = 8 - rangesSavedSec(r);
    expect(f.audio).toContain(`between(t,${Number((2 + out).toFixed(3))},10)`);
  });
});

describe("slow motion and fps", () => {
  it("builds the three fps methods and caps motion interpolation", () => {
    expect(fpsFilter(30, "drop", 10)).toBe("fps=30");
    expect(fpsFilter(60, "blend", 10)).toBe("framerate=fps=60");
    expect(fpsFilter(60, "motion", 10)).toMatch(/^minterpolate=fps=60:mi_mode=mci/);
    expect(() => fpsFilter(60, "motion", 500)).toThrow(/limited to 120s/);
  });
  it("interpolates a pipeline slow-down back to the source rate", () => {
    const p = plan([{ op: "speed", factor: 0.5, interpolate: "blend" }]);
    expect(p.args.join(" ")).toContain("setpts=PTS/0.5,framerate=fps=30");
    expect(p.durationSec).toBe(40);
    expect(() => plan([{ op: "speed", factor: 2, interpolate: "blend" }])).toThrow(/slow motion/);
  });
  it("changes the frame rate with the fps step", () => {
    const p = plan([{ op: "fps", fps: 24, method: "blend" }]);
    expect(p.fps).toBe(24);
    expect(p.summary).toEqual(["fps 24 (blend)"]);
  });
  it("adds the interpolation to the speed tool's args", () => {
    expect(buildSpeedArgs("a.mp4", "b.mp4", 0.5, false, undefined, { filter: "framerate=fps=30" })).toContain("setpts=PTS/0.5,framerate=fps=30");
  });
});
