/** #375: the pipeline `cut` op removes stretches from the middle. */
import { describe, it, expect } from "vitest";
import { mergeIntervals } from "../utils/idle.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { retimeMarkers } from "../utils/chapters.js";

const SRC = { width: 640, height: 360, fps: 30, durationSec: 100, hasAudio: true };
const plan = (steps: PipelineStep[], src = SRC) => planPipeline("in.mp4", "out.mp4", steps, src);
const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";

describe("mergeIntervals", () => {
  it("sorts, merges overlapping and touching ranges, and clamps to the duration", () => {
    expect(mergeIntervals([{ start: 70, end: 74 }, { start: 12, end: 31.5 }, { start: 30, end: 40 }, { start: 40, end: 41 }])).toEqual([
      { start: 12, end: 41 },
      { start: 70, end: 74 },
    ]);
    expect(mergeIntervals([{ start: 95, end: 120 }, { start: 130, end: 140 }], 100)).toEqual([{ start: 95, end: 100 }]);
    expect(mergeIntervals([])).toEqual([]);
  });
});

describe("pipeline cut", () => {
  it("removes the ranges from video and audio and shortens the result", () => {
    const p = plan([{ op: "cut", ranges: [{ start: 70, end: 74 }, { start: 12, end: 31.5 }] }]);
    expect(p.durationSec).toBeCloseTo(76.5, 5);
    const g = graphOf(p.args);
    expect(g).toContain("between(t,12,31.5)");
    expect(g).toContain("between(t,70,74)");
    expect(g).toContain("aselect=");
    expect(p.timeOps).toEqual([{ op: "cut", spans: [{ start: 12, end: 31.5 }, { start: 70, end: 74 }] }]);
    expect(p.summary).toEqual(["cut 2 range(s), 23.5s removed"]);
  });
  it("re-times markers past each cut", () => {
    const p = plan([{ op: "cut", ranges: [{ start: 10, end: 20 }] }]);
    const out = retimeMarkers([{ t: 5, label: "a" }, { t: 30, label: "b" }], p.timeOps);
    expect(out.map((m) => m.t)).toEqual([5, 20]);
  });
  it("applies on the timeline after earlier steps", () => {
    const p = plan([{ op: "trim", start: 10, end: 60 }, { op: "cut", ranges: [{ start: 5, end: 15 }] }]);
    expect(p.durationSec).toBeCloseTo(40, 5);
  });
  it("refuses backwards ranges, ranges past the end, and cutting everything", () => {
    expect(() => plan([{ op: "cut", ranges: [{ start: 9, end: 3 }] }])).toThrow(/ends \(3\) before it starts/);
    expect(() => plan([{ op: "cut", ranges: [{ start: 200, end: 300 }] }])).toThrow(/past the end/);
    expect(() => plan([{ op: "cut", ranges: [{ start: 0, end: 100 }] }])).toThrow(/whole video/);
  });
});
