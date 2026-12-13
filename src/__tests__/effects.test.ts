/** #420: fades, freeze frames, and reverse as pipeline ops. */
import { describe, it, expect } from "vitest";
import { fadeParts, filterColor, freezeParts, reverseParts } from "../utils/effects.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { mapTime, mapWindow } from "../utils/timeline.js";
import { retimeMarkers } from "../utils/chapters.js";

const FRAME = { width: 640, height: 360, fps: 30 };
const SRC = { width: 640, height: 360, fps: 30, durationSec: 10, hasAudio: true };
const plan = (steps: PipelineStep[], src = SRC) => planPipeline("in.mp4", "out.mp4", steps, src);
const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";

describe("filterColor", () => {
  it("accepts names and hex, and refuses anything that could break the graph", () => {
    expect(filterColor(undefined)).toBe("black");
    expect(filterColor("#ff8800")).toBe("0xff8800");
    expect(() => filterColor("red:enable=1")).toThrow(/Invalid color/);
  });
  it("takes what every other color option takes: 0x hex and @alpha (#501)", () => {
    expect(filterColor("0xFF8800")).toBe("0xFF8800");
    expect(filterColor("white@0.5")).toBe("white@0.5");
    expect(filterColor("#ff8800@0.25")).toBe("0xff8800@0.25");
    expect(fadeParts({ in: 1, color: "white@0.5" }, { width: 320, height: 240, fps: 30 }, 10, "t").video).toBe("fade=t=in:st=0:d=1:color=white@0.5");
  });
  it("names the field, and refuses @alpha where asked", () => {
    expect(() => filterColor("blurple", "white", "border color")).toThrow(/Invalid border color "blurple": not a color name ffmpeg knows/);
    expect(() => filterColor("green@0.5", "black", "key color", { alpha: false })).toThrow(/key color "green@0.5": this color takes no @alpha/);
    expect(filterColor("green", "black", "key color", { alpha: false })).toBe("green");
  });
});

describe("fadeParts", () => {
  it("fades the ends of video and audio", () => {
    const f = fadeParts({ in: 0.5, out: 1 }, FRAME, 10, "p0");
    expect(f.video).toBe("fade=t=in:st=0:d=0.5:color=black,fade=t=out:st=9:d=1:color=black");
    expect(f.audio).toEqual(["afade=t=in:st=0:d=0.5", "afade=t=out:st=9:d=1"]);
  });
  it("can leave the audio alone", () => {
    expect(fadeParts({ in: 1, audio: false }, FRAME, 10, "p0").audio).toEqual([]);
  });
  it("dips to a color around a point with a fading layer", () => {
    const f = fadeParts({ at: 4, duration: 1, color: "white" }, FRAME, 10, "p1");
    expect(f.video).toContain("color=c=white:s=640x360:r=30:d=1");
    expect(f.video).toContain("setpts=PTS+3.5/TB[p1k]");
    expect(f.video).toContain("[p1m][p1k]overlay=eof_action=pass");
    expect(f.audio[0]).toContain("between(t,3.5,4.5)");
  });
  it("bottoms out picture and sound together for a dip nearer the start than half its length (#625)", () => {
    const f = fadeParts({ at: 0.2, duration: 1 }, FRAME, 10, "p1");
    expect(f.video).toContain("d=0.7,format=yuva420p,fade=t=in:st=0:d=0.2:alpha=1,fade=t=out:st=0.2:d=0.5:alpha=1,setpts=PTS+0/TB");
    const curve = f.audio[0]!.match(/volume='(.*)':eval/)![1]!;
    const vol = (t: number) =>
      Function("t", "between", `return ${curve.replace(/if\(/g, "iff(")}`.replace("return", "const iff=(c,a,b)=>c?a:b; return"))(t, (x: number, lo: number, hi: number) => x >= lo && x <= hi) as number;
    expect(vol(0)).toBeCloseTo(1);
    expect(vol(0.2)).toBeCloseTo(0);
    expect(vol(0.45)).toBeCloseTo(0.5);
    expect(vol(0.7)).toBeCloseTo(1);
    expect(vol(2)).toBe(1);
  });
  it("takes either the ends or a dip, and checks lengths", () => {
    expect(() => fadeParts({}, FRAME, 10, "p0")).toThrow(/in and\/or out/);
    expect(() => fadeParts({ in: 1, at: 2 }, FRAME, 10, "p0")).toThrow(/in and\/or out/);
    expect(() => fadeParts({ out: 11 }, FRAME, 10, "p0")).toThrow(/longer than/);
    expect(() => fadeParts({ out: 1 }, FRAME, null, "p0")).toThrow(/length/);
  });
});

describe("freezeParts", () => {
  it("splits at the point and holds the frame there, with silence", () => {
    const f = freezeParts(3, 2, 10, "p0");
    expect(f.video).toContain("[p0b]trim=start=3,setpts=PTS-STARTPTS,tpad=start_mode=clone:start_duration=2[p0b1]");
    expect(f.audio).toContain("adelay=delays=2000:all=1");
  });
  it("uses tpad/adelay alone at the start and tpad/apad at the end", () => {
    expect(freezeParts(0, 1, 10, "p0").video).toBe("tpad=start_mode=clone:start_duration=1");
    expect(freezeParts(10, 1, 10, "p0")).toEqual({ video: "tpad=stop_mode=clone:stop=-1,trim=end=11", audio: "apad=pad_dur=1" });
  });
  it("treats a point inside the last frame's interval as the end (#549)", () => {
    expect(freezeParts(9.95, 3, 10, "p0", 10).video).toBe("tpad=stop_mode=clone:stop=-1,trim=end=13");
    expect(freezeParts(9.85, 3, 10, "p0", 10).video).toContain("split");
  });
  it("refuses a point past the end", () => {
    expect(() => freezeParts(12, 1, 10, "p0")).toThrow(/past the end/);
  });
});

describe("reverseParts", () => {
  it("reverses a middle range in place", () => {
    const r = reverseParts(2, 4, "replace", 10, "p0");
    expect(r.video).toMatch(/^split=3\[p0q0\]\[p0q1\]\[p0q3\];/);
    expect(r.video).toContain("[p0q1]trim=start=2:end=4,setpts=PTS-STARTPTS,reverse[p0q1o]");
    expect(r.video).toMatch(/\[p0q0o\]\[p0q1o\]\[p0q3o\]concat=n=3:v=1:a=0$/);
    expect(r.audio).toContain("areverse");
    expect(r.addedSec).toBe(0);
  });
  it("plays a boomerang forwards then backwards", () => {
    const r = reverseParts(0, 2, "boomerang", 10, "p0");
    expect(r.video).toMatch(/^split=3/);
    expect(r.addedSec).toBe(2);
  });
  it("caps the range it holds in memory", () => {
    expect(() => reverseParts(0, 40, "replace", 60, "p0")).toThrow(/at most 30s/);
    expect(() => reverseParts(12, 14, "replace", 10, "p0")).toThrow(/empty/);
  });
});

describe("an inserted shift (#420)", () => {
  it("moves only the times at or after the insertion point", () => {
    const ops = [{ op: "shift" as const, sec: 2, at: 3 }];
    expect(mapTime(1, ops)).toBe(1);
    expect(mapTime(5, ops)).toBe(7);
    expect(mapWindow(2, 4, ops)).toEqual([2, 6]);
    expect(retimeMarkers([{ t: 1, label: "a" }, { t: 4, label: "b" }], ops).map((m) => m.t)).toEqual([1, 6]);
  });
});

describe("pipeline fade, freeze, reverse", () => {
  it("lengthens the video and moves later times for a freeze and a boomerang", () => {
    const p = plan([{ op: "freeze", at: 3, duration: 2 }, { op: "reverse", start: 1, end: 2, mode: "boomerang" }, { op: "fade", in: 0.5, out: 0.5 }]);
    expect(p.durationSec).toBe(13);
    expect(p.timeOps).toEqual([{ op: "shift", sec: 2, at: 3 }, { op: "shift", sec: 1, at: 2 }]);
    expect(graphOf(p.args)).toContain("fade=t=out:st=12.5:d=0.5");
    expect(p.summary).toEqual(["freeze 2s at 3s", "reverse 1-2s (boomerang)", "fade in 0.5s, out 0.5s (black)"]);
  });
  it("keeps the audio filters out of a silent source's graph", () => {
    const p = plan([{ op: "fade", in: 1 }], { ...SRC, hasAudio: false });
    expect(graphOf(p.args)).not.toContain("afade");
  });
});
