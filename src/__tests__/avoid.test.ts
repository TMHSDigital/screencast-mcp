/** Overlay layers that get out of the way of clicks (#435). */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AVOID_TIMING, avoidKeyframes, type AvoidKeyframe, type Box, type Point } from "../utils/avoid.js";
import { planPipeline } from "../utils/pipeline.js";
import { checkSteps } from "../utils/pipelineRun.js";

const FRAME = { width: 1280, height: 720 };
// A 240x180 bubble in the bottom-right corner, 20 px in.
const HOME: Box = { x: 1020, y: 520, w: 240, h: 180 };

/** Where the keyframes put the layer at time t, as keyframeExpr draws it:
 * each change eased (smoothstep) across the gap from the keyframe before. */
function at(keys: AvoidKeyframe[], t: number): { x: number; y: number } {
  const ks = [...keys].sort((a, b) => a.t - b.t);
  let x = ks[0]!.x;
  let y = ks[0]!.y;
  for (let i = 1; i < ks.length; i++) {
    const a = ks[i - 1]!;
    const b = ks[i]!;
    const s = Math.min(1, Math.max(0, (t - a.t) / Math.max(0.001, b.t - a.t)));
    const e = s * s * (3 - 2 * s);
    x += (b.x - a.x) * e;
    y += (b.y - a.y) * e;
  }
  return { x, y };
}

const covers = (keys: AvoidKeyframe[] | null, c: Point) => {
  const p = keys ? at(keys, c.t) : HOME;
  return c.x >= p.x && c.x <= p.x + HOME.w && c.y >= p.y && c.y <= p.y + HOME.h;
};

/** Times at which the layer starts a move. */
const moves = (keys: AvoidKeyframe[]) => keys.filter((k, i) => i > 0 && (k.x !== keys[i - 1]!.x || k.y !== keys[i - 1]!.y)).map((k) => k.t);

describe("avoidKeyframes", () => {
  it("stays put when no click lands under the layer", () => {
    expect(avoidKeyframes(HOME, FRAME, [{ t: 2, x: 100, y: 100 }, { t: 3, x: 640, y: 360 }], 0, 10)).toBeNull();
  });

  it("is out of the way at every click under it, and home again afterwards", () => {
    const clicks = [{ t: 1, x: 300, y: 300 }, { t: 4, x: 1100, y: 600 }, { t: 9, x: 400, y: 200 }];
    const keys = avoidKeyframes(HOME, FRAME, clicks, 0, 12)!;
    expect(keys).not.toBeNull();
    for (const c of clicks) expect(covers(keys, c), `click at ${c.t}`).toBe(false);
    // Mirrored to the bottom-left corner, and back home after the quiet period.
    expect(at(keys, 4)).toEqual({ x: 20, y: 520 });
    expect(at(keys, 4 + AVOID_TIMING.holdSec + AVOID_TIMING.moveSec + 0.01)).toEqual({ x: 1020, y: 520 });
  });

  it("stays away through a burst of clicks instead of bouncing", () => {
    // A click under the bubble every 1.5 s for 9 s.
    const clicks = Array.from({ length: 7 }, (_, i) => ({ t: 2 + i * 1.5, x: 1150, y: 640 }));
    const keys = avoidKeyframes(HOME, FRAME, clicks, 0, 20)!;
    for (const c of clicks) expect(covers(keys, c)).toBe(false);
    // One move away and one back, however many clicks.
    expect(moves(keys)).toHaveLength(2);
    const ts = moves(keys);
    expect(ts[1]! - ts[0]!).toBeGreaterThan(AVOID_TIMING.holdSec);
  });

  it("goes to a corner with no click in it", () => {
    // Clicks under home and in the bottom-left; the top-right is free.
    const clicks = [{ t: 2, x: 1100, y: 600 }, { t: 2.5, x: 100, y: 600 }];
    const keys = avoidKeyframes(HOME, FRAME, clicks, 0, 10)!;
    expect(at(keys, 2)).toEqual({ x: 1020, y: 20 });
    for (const c of clicks) expect(covers(keys, c)).toBe(false);
  });

  it("never moves more than once in the quiet period, over a random log", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const clicks = Array.from({ length: 80 }, () => ({ t: rnd() * 120, x: rnd() * 1280, y: rnd() * 720 })).sort((a, b) => a.t - b.t);
    const keys = avoidKeyframes(HOME, FRAME, clicks, 0, 120)!;
    // Clicks under home are never covered; a free corner may still hold one.
    const underHome = clicks.filter((c) => c.x >= HOME.x && c.y >= HOME.y);
    expect(underHome.length).toBeGreaterThan(0);
    for (const c of underHome) expect(covers(keys, c), `click at ${c.t.toFixed(2)}`).toBe(false);
    // A return home always follows at least holdSec with no click there.
    const ts = moves(keys);
    for (let i = 1; i < ts.length; i += 2) expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(AVOID_TIMING.holdSec);
  });
});

describe("pipeline overlay avoid", () => {
  const IMG = { width: 240, height: 180, still: true };
  const src = { width: 1280, height: 720, fps: 30, durationSec: 10, hasAudio: false };

  it("animates the layer from the logged clicks, moved through an earlier trim", () => {
    const p = planPipeline(
      "in.mp4",
      "out.mp4",
      [{ op: "trim", start: 2, end: 10 }, { op: "overlay", layers: [{ file: "cam.png", x: 1020, y: 520, avoid: true }] }],
      src,
      {},
      "standard",
      { layers: { 1: [IMG] }, clicks: { 1: [{ t: 5, x: 1100, y: 600 }] } },
    );
    const graph = p.args[p.args.indexOf("-filter_complex") + 1]!;
    // The click at 5 s is at 3 s after the trim: the bubble leaves at 2.5 s,
    // is clear by 2.8 s, and starts back 2 s after the click.
    expect(graph).toContain("x='1020+(-1000)*(clip((t-2.5)/0.3,0,1)");
    expect(graph).toContain("(1000)*(clip((t-5)/0.3,0,1)");
    expect(p.summary).toContain("overlay: 1 layer(s) move for clicks");
  });

  it("leaves a layer static when no click is under it", () => {
    const steps = [{ op: "overlay" as const, layers: [{ file: "cam.png", x: 1020, y: 520, avoid: true }] }];
    const opts = { layers: { 0: [IMG] }, clicks: { 0: [{ t: 5, x: 100, y: 100 }] } };
    const p = planPipeline("in.mp4", "out.mp4", steps, src, {}, "standard", opts);
    const q = planPipeline("in.mp4", "out.mp4", [{ op: "overlay", layers: [{ file: "cam.png", x: 1020, y: 520 }] }], src, {}, "standard", { layers: { 0: [IMG] } });
    expect(p.args).toEqual(q.args);
    expect(p.summary).toContain("overlay: 0 layer(s) move for clicks");
  });

  it("hit-tests and mirrors a circle layer by the circle it draws (#557)", () => {
    // A 480x270 camera drawn as a circle: the picture is the 270 px square at x=20.
    const cam = { width: 1280, height: 720, still: false };
    const circle = { file: "cam.mp4", width: 480, shape: "circle" as const, x: 20, y: 430, avoid: true };
    const plan = (t: number, x: number, y: number) =>
      planPipeline("in.mp4", "out.mp4", [{ op: "overlay", layers: [circle] }], src, {}, "standard", { layers: { 0: [cam] }, clicks: { 0: [{ t, x, y }] } });
    // Right of the circle but inside the uncropped 480 px box: no move.
    expect(plan(5, 400, 500).summary).toContain("overlay: 0 layer(s) move for clicks");
    // On the circle: it moves to the mirrored corner, 20 px from the right edge (1280 - 270 - 20).
    const p = plan(5, 100, 500);
    expect(p.summary).toContain("overlay: 1 layer(s) move for clicks");
    expect(p.args[p.args.indexOf("-filter_complex") + 1]).toContain("x='20+(970)*");
  });

  it("refuses x/y keyframes and a layer after a zoom", () => {
    const opts = { layers: { 0: [IMG], 1: [IMG] }, clicks: { 0: [{ t: 5, x: 1100, y: 600 }], 1: [{ t: 5, x: 1100, y: 600 }] } };
    expect(() =>
      planPipeline("in.mp4", "out.mp4", [{ op: "overlay", layers: [{ file: "cam.png", avoid: true, keyframes: [{ t: 1, x: 5 }] }] }], src, {}, "standard", opts),
    ).toThrow(/no x, y or width keyframes/);
    expect(() =>
      planPipeline("in.mp4", "out.mp4", [{ op: "zoom", keyframes: [{ t: 0, x: 0, y: 0, width: 640, height: 360 }] }, { op: "overlay", layers: [{ file: "cam.png", avoid: true }] }], src, {}, "standard", opts),
    ).toThrow(/avoid must come before zoom/);
  });

  it("reads the clicks from the event log, and says when there is none", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-avoid-"));
    try {
      const input = join(dir, "rec.mp4");
      const cam = join(dir, "cam.png");
      writeFileSync(cam, "png");
      const step = { op: "overlay" as const, layers: [{ file: cam, avoid: true }] };
      expect(() => checkSteps([step], input)).toThrow(/avoid needs an event log/);
      const log = join(dir, "rec.events.jsonl");
      writeFileSync(log, `${JSON.stringify({ t: 1.5, type: "down", x: 10, y: 20, inFrame: true, button: "left" })}\n`);
      expect(checkSteps([step], input)).toEqual({ 0: [{ t: 1.5, x: 10, y: 20 }] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
