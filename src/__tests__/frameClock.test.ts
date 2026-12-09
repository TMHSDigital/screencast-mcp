// walkFrameAndClock (#479) is what redact with secrets and track use to put
// source pixels and seconds onto a later step's frame and clock. It must give
// the planner's own answer: the same geometry, size, time ops and length.
import { describe, it, expect } from "vitest";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { walkFrameAndClock } from "../utils/frameClock.js";

const SRC = { width: 1920, height: 1080, fps: 30, durationSec: 60, hasAudio: true };

/** A small seeded generator, so a failure reproduces. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A valid list of crops, scales, trims and cuts. */
function randomSteps(seed: number): PipelineStep[] {
  const r = rng(seed);
  const even = (v: number) => Math.max(16, Math.round(v / 2) * 2);
  let W = SRC.width, H = SRC.height, dur = SRC.durationSec;
  const steps: PipelineStep[] = [];
  const n = 1 + Math.floor(r() * 5);
  for (let k = 0; k < n; k++) {
    const pick = r();
    if (pick < 0.25) {
      const w = even(W * (0.4 + r() * 0.5)), h = even(H * (0.4 + r() * 0.5));
      const x = Math.floor(r() * (W - w)), y = Math.floor(r() * (H - h));
      steps.push({ op: "crop", x, y, width: w, height: h });
      [W, H] = [w, h];
    } else if (pick < 0.5) {
      const width = even(W * (0.5 + r()));
      steps.push({ op: "scale", width });
      H = Math.max(2, Math.round((H * width) / W / 2) * 2);
      W = width;
    } else if (pick < 0.75 && dur > 6) {
      const start = Math.round(r() * dur * 0.3 * 100) / 100;
      const end = Math.round((start + 2 + r() * (dur - start - 2)) * 100) / 100;
      steps.push(r() < 0.5 ? { op: "trim", start, end } : { op: "trim", start, duration: Math.round((end - start) * 100) / 100 });
      dur = Math.min(dur, end) - start;
    } else if (dur > 6 && r() < 0.35) {
      // A cut that runs past the end: the planner clamps it to the length.
      const a = Math.round((dur * 0.5 + r() * dur * 0.3) * 100) / 100;
      steps.push({ op: "cut", ranges: [{ start: a, end: Math.round((dur + 1 + r() * 5) * 100) / 100 }] });
      dur = a;
    } else if (dur > 6) {
      const a = Math.round(r() * (dur - 4) * 100) / 100;
      const b = Math.round((a + 0.5 + r() * 2) * 100) / 100;
      steps.push({ op: "cut", ranges: [{ start: a, end: b }] });
      dur -= b - a;
    }
  }
  return steps;
}

describe("walkFrameAndClock (#479)", () => {
  it.each(Array.from({ length: 60 }, (_, i) => i + 1))("matches the planner for random step list %i", (seed) => {
    const steps = randomSteps(seed);
    const plan = planPipeline("in.mp4", "out.mp4", steps, SRC);
    const walk = walkFrameAndClock(steps, SRC);
    expect([walk.width, walk.height], JSON.stringify(steps)).toEqual([plan.width, plan.height]);
    expect(walk.timeOps).toEqual(plan.timeOps);
    expect(walk.durationSec).toBeCloseTo(plan.durationSec!, 2);
    for (const k of ["sx", "sy", "ox", "oy"] as const) expect(walk.geo![k]).toBeCloseTo(plan.geometry![k], 9);
  });

  it("drops the geometry at the first step that moves the content, and the length at one that retimes", () => {
    const w = walkFrameAndClock(
      [{ op: "crop", x: 0, y: 0, width: 640, height: 360 }, { op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 320, height: 180 }] }, { op: "speed", factor: 2 }, { op: "reframe", aspect: "9:16" }] as PipelineStep[],
      SRC,
    );
    expect(w.geo).toBeNull();
    expect(w.movedBy).toBe("zoom");
    expect(w.durationSec).toBeNull();
    expect(w.retimedBy).toBe("speed");
  });
});
