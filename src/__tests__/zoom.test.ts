import { describe, it, expect } from "vitest";
import { argAfter, defined } from "./testUtils.js";
import { keyframesToViews, viewExpr, buildZoomArgs, planAutoZoom, planClickZoom, fitView, ringFilters, ringSize, cutSpans, zoomedSpans, zoomGraph, MAX_ZOOM_PARTS, RING_SEC } from "../utils/zoom.js";

/** Evaluate a zoompan expression at input time `it` (clip as in ffmpeg),
 * rounded to hide float noise from the summed eases. */
function evalExpr(expr: string, it: number): number {
  const v = new Function("clip", "it", `return ${expr};`)(
    (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x)),
    it,
  ) as number;
  return Math.round(v * 1e9) / 1e9;
}

const W = 1280;
const H = 720;

describe("zoom (#119)", () => {
  it("turns rectangles into zoom + centre, adding a full-frame start", () => {
    const v = keyframesToViews([{ t: 2, x: 640, y: 360, width: 320, height: 180 }, { t: 5, full: true }], W, H);
    expect(v).toEqual([
      { t: 0, z: 1, cx: 640, cy: 360 },
      { t: 2, z: 4, cx: 800, cy: 450 },
      { t: 5, z: 1, cx: 640, cy: 360 },
    ]);
  });

  it("caps zoom, and fits non-matching aspect ratios inside the rectangle", () => {
    expect(keyframesToViews([{ t: 0, x: 0, y: 0, width: 10, height: 10 }], W, H)[0]?.z).toBe(6);
    expect(keyframesToViews([{ t: 0, x: 0, y: 0, width: 640, height: 100 }], W, H)[0]?.z).toBe(2);
    expect(() => keyframesToViews([], W, H)).toThrow();
    expect(() => keyframesToViews([{ t: -1, full: true }], W, H)).toThrow();
  });

  it("holds each view, then eases into the next over the transition", () => {
    const views = keyframesToViews([{ t: 2, x: 640, y: 360, width: 320, height: 180 }, { t: 5, full: true }], W, H);
    const z = viewExpr(views, "z", 0.6);
    expect(evalExpr(z, 0)).toBe(1);
    expect(evalExpr(z, 1.39)).toBe(1); // still holding before the ease
    expect(evalExpr(z, 1.7)).toBeCloseTo(2.5, 5); // halfway: smoothstep(0.5) = 0.5
    expect(evalExpr(z, 2)).toBe(4); // reached at the keyframe
    expect(evalExpr(z, 4)).toBe(4); // holding
    expect(evalExpr(z, 5)).toBe(1); // back out
    expect(evalExpr(z, 99)).toBe(1);
    const cx = viewExpr(views, "cx", 0.6);
    expect(evalExpr(cx, 1.55)).toBeGreaterThan(640);
    expect(evalExpr(cx, 1.55)).toBeLessThan(720); // eased: slow at the start
  });

  it("keeps the expression flat for any number of keyframes (#225)", () => {
    const kfs = Array.from({ length: 300 }, (_, i) =>
      i % 2 ? { t: i + 1, full: true } : { t: i + 1, x: 100, y: 100, width: 320, height: 180 },
    );
    const z = viewExpr(keyframesToViews(kfs, W, H), "z", 0.6);
    expect(z).not.toMatch(/if\(/);
    expect(evalExpr(z, 1)).toBe(4);
    expect(evalExpr(z, 2)).toBe(1);
    expect(evalExpr(z, 299)).toBe(4);
    expect(evalExpr(z, 400)).toBe(1);
  });

  it("shortens the transition when keyframes are closer than it", () => {
    const views = keyframesToViews([{ t: 0.2, x: 0, y: 0, width: 640, height: 360 }], W, H);
    const z = viewExpr(views, "z", 0.6);
    expect(evalExpr(z, 0)).toBe(1);
    expect(evalExpr(z, 0.2)).toBe(2);
  });

  it("renders with zoompan on a 2x upscale at the source size and frame rate", () => {
    // Zoomed from the first frame to the last: the one chain, as a plain -vf.
    const held = [{ t: 0, x: 0, y: 0, width: 640, height: 360 }];
    const a = buildZoomArgs("in.mp4", "o.mp4", keyframesToViews(held, W, H), { width: W, height: H, fps: 30 });
    const vf = argAfter(a, "-vf");
    expect(vf.startsWith("fps=30,scale=2560:1440,zoompan=z='")).toBe(true);
    expect(vf).toContain(":d=1:s=1280x720:fps=30");
    expect(vf).toContain("x='clip((");
    const big = buildZoomArgs("in.mp4", "o.mp4", keyframesToViews(held, 3840, 2160), { width: 3840, height: 2160, fps: 60 });
    expect(argAfter(big, "-vf").includes(",scale=3840:2160,")).toBe(true);
  });

  describe("only the zoomed spans are rescaled (#475)", () => {
    const size = { width: W, height: H, fps: 30 };
    const io = { in: "[0:v]", out: "[v]", tag: "" };
    // In by 10 s, back out by 14 s, with 0.6 s eases.
    const inOut = keyframesToViews([{ t: 10, x: 400, y: 200, width: 640, height: 360 }, { t: 14, full: true }], W, H);

    it("finds each span from the start of the ease in to the end of the ease out, in whole frames", () => {
      expect(zoomedSpans(inOut, 0.6, 30)).toEqual([{ from: 282, to: 420 }]);
      // A view that is never left runs to the end.
      expect(zoomedSpans(keyframesToViews([{ t: 5, x: 0, y: 0, width: 640, height: 360 }], W, H), 0.6, 30)).toEqual([{ from: 132, to: null }]);
      // Two zooms far apart stay two spans; close together they merge.
      const two = (gap: number) => keyframesToViews([{ t: 2, x: 0, y: 0, width: 640, height: 360 }, { t: 3, full: true }, { t: 3 + gap, x: 0, y: 0, width: 640, height: 360 }, { t: 4 + gap, full: true }], W, H);
      expect(zoomedSpans(two(5), 0.6, 30)).toEqual([{ from: 42, to: 90 }, { from: 222, to: 270 }]);
      expect(zoomedSpans(two(0.6), 0.6, 30)).toEqual([{ from: 42, to: 138 }]);
      // Moving between two full-frame views is not a zoom, whatever the centres.
      expect(zoomedSpans(keyframesToViews([{ t: 1, full: true }, { t: 4, full: true }], W, H), 0.6, 30)).toEqual([]);
      // An ease shorter than the transition starts at the previous keyframe.
      expect(zoomedSpans(keyframesToViews([{ t: 0.2, x: 0, y: 0, width: 640, height: 360 }], W, H), 0.6, 30)).toEqual([{ from: 0, to: null }]);
    });

    it("cuts only where it pays: joins near spans, keeps parts two frames or longer, and gives up past the cap", () => {
      // 30 fps: a pass-through under 2 s (60 frames) is not cut out.
      expect(cutSpans([{ from: 282, to: 420 }], 30)).toEqual([{ from: 282, to: 420 }]);
      expect(cutSpans([{ from: 42, to: 90 }, { from: 222, to: 270 }], 30)).toEqual([{ from: 0, to: 90 }, { from: 222, to: 270 }]);
      expect(cutSpans([{ from: 100, to: 130 }, { from: 189, to: 200 }, { from: 400, to: null }], 30)).toEqual([{ from: 100, to: 200 }, { from: 400, to: null }]);
      expect(cutSpans([{ from: 100, to: 130 }, { from: 150, to: null }], 30)).toEqual([{ from: 100, to: null }]);
      // ffmpeg's concat gives a one-frame part no length, so none is ever cut.
      expect(cutSpans([{ from: 100, to: 101 }], 30)).toEqual([{ from: 100, to: 102 }]);
      expect(cutSpans([{ from: 0, to: 5 }, { from: 6, to: 9 }, { from: 10, to: 13 }], 10)).toEqual([{ from: 0, to: 13 }]);
      const many = Array.from({ length: MAX_ZOOM_PARTS + 1 }, (_, k) => ({ from: 100 + k * 200, to: 150 + k * 200 }));
      expect(cutSpans(many.slice(0, MAX_ZOOM_PARTS), 30)).toHaveLength(MAX_ZOOM_PARTS);
      expect(cutSpans(many, 30)).toEqual([{ from: 0, to: null }]);
      expect(cutSpans([], 30)).toEqual([]);
    });

    it("cuts by frame number, zooms only the zoomed parts, and joins them in order", () => {
      const g = zoomGraph(inOut, size, 0.6, io);
      expect(g).toHaveLength(5);
      expect(g[0]).toBe("[0:v]fps=30,split=3[zs0][zs1][zs2]");
      expect(g[1]).toBe("[zs0]trim=start_frame=0:end_frame=282,setpts=PTS-STARTPTS,setsar=1[zp0]");
      expect(g[2]).toMatch(/^\[zs1\]trim=start_frame=282:end_frame=420,scale=2560:1440,zoompan=z='.*:d=1:s=1280x720:fps=30,setpts=PTS-STARTPTS,setsar=1\[zp1\]$/);
      expect(g[3]).toBe("[zs2]trim=start_frame=420,setpts=PTS-STARTPTS,setsar=1[zp2]");
      expect(g[4]).toBe("[zp0][zp1][zp2]concat=n=3:v=1:a=0[v]");
      // Exactly one part holds the two rescales.
      expect(g.filter((s) => s.includes("zoompan"))).toHaveLength(1);
    });

    it("starts or ends on a zoomed part without an empty one beside it, and tags its labels", () => {
      const fromStart = zoomGraph(keyframesToViews([{ t: 0, x: 0, y: 0, width: 640, height: 360 }, { t: 3, full: true }], W, H), size, 0.6, { in: "[a]", out: "[b]", tag: "p4" });
      expect(fromStart[0]).toBe("[a]fps=30,split=2[p4zs0][p4zs1]");
      expect(fromStart[1]?.startsWith("[p4zs0]trim=start_frame=0:end_frame=90,scale=")).toBe(true);
      expect(fromStart.at(-1)).toBe("[p4zp0][p4zp1]concat=n=2:v=1:a=0[b]");
      const toEnd = zoomGraph(keyframesToViews([{ t: 5, x: 0, y: 0, width: 640, height: 360 }], W, H), size, 0.6, io);
      expect(toEnd).toHaveLength(4);
      expect(toEnd[2]?.startsWith("[zs1]trim=start_frame=132,scale=")).toBe(true);
    });

    it("is one statement when there is nothing to cut: never zoomed, or zoomed throughout", () => {
      expect(zoomGraph(keyframesToViews([{ t: 1, full: true }], W, H), size, 0.6, io)).toEqual(["[0:v]fps=30[v]"]);
      const whole = zoomGraph(keyframesToViews([{ t: 0, x: 0, y: 0, width: 640, height: 360 }], W, H), size, 0.6, io);
      expect(whole).toHaveLength(1);
      expect(whole[0]?.startsWith("[0:v]fps=30,scale=2560:1440,zoompan=")).toBe(true);
    });

    it("renders a cut zoom as a filter graph that keeps the audio", () => {
      const args = buildZoomArgs("in.mp4", "o.mp4", inOut, size);
      expect(args).not.toContain("-vf");
      expect(argAfter(args, "-filter_complex")).toBe(zoomGraph(inOut, size, 0.6, io).join(";"));
      expect(args.join(" ")).toContain("-map [v] -map 0:a?");
      // Nothing to zoom is nothing to rescale.
      expect(argAfter(buildZoomArgs("in.mp4", "o.mp4", keyframesToViews([{ t: 1, full: true }], W, H), size), "-vf")).toBe("fps=30");
    });
  });

  it("fits a view around a change: padded, frame-shaped, at least min size, inside the frame", () => {
    expect(fitView({ x: 880, y: 430, width: 80, height: 40 }, W, H, 512, 288)).toEqual({ x: 664, y: 306, width: 512, height: 288 });
    expect(fitView({ x: 1250, y: 700, width: 30, height: 20 }, W, H, 512, 288)).toEqual({ x: 768, y: 432, width: 512, height: 288 });
  });

  it("plans a zoom into a localised change and back out, ignoring whole-screen changes", () => {
    const w = 64;
    const h = 36;
    const blank = new Uint8Array(w * h).fill(100);
    const withBox = blank.slice();
    for (let y = 16; y < 20; y++) for (let x = 40; x < 48; x++) withBox[y * w + x] = 250;
    const navy = new Uint8Array(w * h).fill(20);
    // 0.25 s steps: still, box appears at 1 s, stays, box gone at 2 s, still, full change at 4 s.
    const frames = [blank, blank, blank, blank, withBox, withBox, withBox, withBox, blank, blank, blank, blank, blank, blank, blank, blank, navy, navy];
    const kfs = planAutoZoom(frames, w, h, W, H, { step: 0.25, holdSec: 1 });
    expect(kfs).toHaveLength(2);
    const zoomIn = defined(kfs[0]);
    expect(zoomIn.t).toBe(1);
    expect(zoomIn.full).toBeUndefined();
    expect(zoomIn.x! + zoomIn.width! / 2).toBeGreaterThan(800); // centred on the box, right of centre
    expect(kfs[1]).toEqual({ t: 3, full: true }); // last change at 2 s + 1 s hold
  });

  it("zooms toward clicks, pans between clicks close in time, and zooms out after the hold (#119)", () => {
    const kfs = planClickZoom(
      [
        { t: 1, x: 200, y: 150 },
        { t: 1.8, x: 1000, y: 600 }, // same run: pan
        { t: 2, x: 1001, y: 601 }, // same spot: no new keyframe
        { t: 8, x: 640, y: 360 }, // new run after a gap
      ],
      W,
      H,
      { holdSec: 2, transition: 0.6 },
    );
    expect(kfs.map((k) => (k.full ? `out@${k.t}` : `in@${k.t}`))).toEqual(["in@1", "in@1.8", "out@4", "in@8", "out@10"]);
    const first = defined(kfs[0]);
    expect(first.x).toBe(0); // centred on the click, then clamped inside the frame
    expect(200).toBeGreaterThan(first.x!);
    expect(200).toBeLessThan(first.x! + first.width!);
    expect(first.width).toBeCloseTo(W / 2.5, 0); // the default max zoom
    expect(planClickZoom([], W, H)).toEqual([]);
  });

  it("keeps click keyframes at least one transition apart", () => {
    const kfs = planClickZoom([{ t: 0.1, x: 100, y: 100 }, { t: 0.2, x: 1100, y: 600 }], W, H, { transition: 0.6, holdSec: 2 });
    const times = kfs.map((k) => k.t);
    for (const [i, t] of times.entries()) if (i > 0) expect(t - defined(times[i - 1])).toBeGreaterThanOrEqual(0.6 - 1e-9);
  });

  it("takes its labels from the caller when the rings are part of a larger graph", () => {
    const steps = ringFilters([{ t: 1, x: 100, y: 80 }, { t: 2, x: 50, y: 60 }], W, H, 30, "red", { in: "[v3]", out: "[p4rings]", tag: "p4" });
    expect(steps[0]?.endsWith("[p4ring0]")).toBe(true);
    expect(steps[1]).toMatch(/^\[v3\]\[p4ring0\]overlay=.*\[p4r0\]$/);
    expect(steps[3]).toMatch(/^\[p4r0\]\[p4ring1\]overlay=.*\[p4rings\]$/);
  });

  it("draws one timed, centred ring per click, before the zoom", () => {
    const steps = ringFilters([{ t: 1.5, x: 100, y: 80 }, { t: 3, x: 400, y: 300 }], W, H, 30, "#FFB454");
    const D = ringSize(W, H);
    expect(D).toBe(64);
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain(`color=c=#FFB454:s=${D}x${D}:r=30:d=${RING_SEC}`);
    expect(steps[0]).toContain("setpts=PTS+1.5/TB[ring0]");
    expect(steps[1]).toBe(`[in][ring0]overlay=x=${100 - D / 2}:y=${80 - D / 2}:eof_action=pass[r0]`);
    expect(steps[3]?.endsWith("[out]")).toBe(true);
    const args = buildZoomArgs("in.mp4", "o.mp4", keyframesToViews([{ t: 0, x: 0, y: 0, width: 640, height: 360 }], W, H), { width: W, height: H, fps: 30 }, 0.6, "draft", {
      clicks: [{ t: 1, x: 10, y: 10 }],
      color: "red",
    });
    const graph = argAfter(args, "-filter_complex");
    expect(graph.startsWith("[0:v]null[in];color=c=red")).toBe(true);
    expect(graph).toContain("[out]fps=30,scale=2560:1440,zoompan=");
    expect(args).toContain("0:a?");
    expect(args).not.toContain("-vf");
  });
});
