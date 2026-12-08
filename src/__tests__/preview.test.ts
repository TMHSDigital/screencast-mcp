/** #430: preview renders and edit-boundary marks. */
import { describe, it, expect } from "vitest";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";

const SRC = { width: 1920, height: 1080, fps: 60, durationSec: 30, hasAudio: true };
const plan = (steps: PipelineStep[], opts = {}) => planPipeline("in.mp4", "out.mp4", steps, SRC, {}, "standard", opts);

describe("edit marks", () => {
  it("puts each edit's moments on the result's clock", () => {
    const p = plan([
      { op: "zoom", keyframes: [{ t: 4, x: 0, y: 0, width: 960, height: 540 }] },
      { op: "freeze", at: 2, duration: 3 },
      { op: "fade", at: 20, duration: 1 },
    ]);
    // The zoom keyframe at 4 s is after the freeze at 2 s, so it moves to 7 s.
    expect(p.marks).toEqual([
      { t: 2, label: "step 2 freeze" },
      { t: 7, label: "step 1 zoom" },
      { t: 20, label: "step 3 fade dip" },
    ]);
  });
});

describe("preview", () => {
  it("adds a small, slow-rate draft tail and an output-side range after a timed step", () => {
    const p = plan([{ op: "fade", at: 20, duration: 1 }], { preview: { range: { start: 5, end: 9 } } });
    const g = p.args[p.args.indexOf("-filter_complex") + 1];
    expect(g).toContain("scale=-2:'min(480,ih)',fps=15[pview]");
    expect(p.args).toContain("ultrafast");
    expect(p.args.slice(-5, -1)).toEqual(["-ss", "5", "-to", "9"]);
    expect(p.args.indexOf("-ss")).toBeGreaterThan(p.args.indexOf("-i"));
    expect([p.width, p.height, p.fps]).toEqual([854, 480, 15]);
    expect(() => plan([{ op: "scale", width: 640 }], { preview: { range: { start: 5, end: 2 } } })).toThrow(/previewRange/);
  });

  it("drops frames to 15 fps before any step filters them (#477)", () => {
    const p = plan([{ op: "zoom", keyframes: [{ t: 4, x: 0, y: 0, width: 960, height: 540 }] }], { preview: {} });
    const g = p.args[p.args.indexOf("-filter_complex") + 1]!;
    expect(g.startsWith("[0:v]fps=15[pin];[pin]")).toBe(true);
    // The zoom plans at the preview's rate.
    expect(g).toContain("fps=15");
    expect(g).not.toContain("fps=60");
    const full = plan([{ op: "zoom", keyframes: [{ t: 4, x: 0, y: 0, width: 960, height: 540 }] }]);
    expect(full.args[full.args.indexOf("-filter_complex") + 1]).not.toContain("[pin]");
  });

  it("seeks the input to the range when only space-changing steps come first (#477)", () => {
    const p = plan([{ op: "crop", x: 0, y: 0, width: 1920, height: 1080 }], { preview: { range: { start: 5, end: 9 } } });
    expect(p.args.slice(1, 6)).toEqual(["-ss", "5", "-t", "4", "-i"]);
    expect(p.args.filter((a) => a === "-ss")).toHaveLength(1);
    expect(p.args).not.toContain("-to");
  });

  it("adds the range to a leading trim's seek and keeps it inside the trim", () => {
    const p = plan([{ op: "trim", start: 10, end: 20 }, { op: "scale", width: 640 }], { preview: { range: { start: 8, end: 15 } } });
    expect(p.args.slice(1, 6)).toEqual(["-ss", "18", "-t", "2", "-i"]);
    // A range past the trim's end falls back to the output side.
    const late = plan([{ op: "trim", start: 10, end: 20 }], { preview: { range: { start: 12, end: 15 } } });
    expect(late.args.slice(1, 5)).toEqual(["-ss", "10", "-t", "10"]);
    const out = late.args.lastIndexOf("-ss");
    expect(late.args.slice(out, out + 4)).toEqual(["-ss", "12", "-to", "15"]);
  });
});
