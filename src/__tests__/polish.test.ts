/**
 * Pipeline polish ops and recipes (#244): cut_idle, audio, burn_subtitles,
 * zoom follow:"clicks", the timeline helpers that re-time everything through
 * a cut, and recipe expansion.
 */
import { describe, it, expect } from "vitest";
import { planPipeline, probeArgs, sidecarCues, type PipelineStep, type PipelineStepInput } from "../utils/pipeline.js";
import { cutShift, mapTime, mapWindow, mapSpans, retimeCues, retimeAss } from "../utils/timeline.js";
import { retimeMarkers, type TimeOp } from "../utils/chapters.js";
import { retimeBadges } from "../utils/keystrokes.js";
import { applyOverrides, recipeSteps, PR_DEMO_MAX_BYTES } from "../utils/recipes.js";
import { buildLoudnessMeasureArgs, loudnessTarget } from "../utils/audio.js";

const SRC = { width: 320, height: 240, fps: 30, durationSec: 20, hasAudio: true };
const fc = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";

describe("timeline helpers", () => {
  const cut: TimeOp = { op: "cut", spans: [{ start: 2, end: 5 }, { start: 10, end: 12 }] };
  it("closes up removed spans; a time inside one lands where it was", () => {
    expect(cutShift(1, cut.op === "cut" ? cut.spans : [])).toBe(0);
    expect(mapTime(1, [cut])).toBe(1);
    expect(mapTime(3, [cut])).toBe(2);
    expect(mapTime(8, [cut])).toBe(5);
    expect(mapTime(15, [cut])).toBe(10);
  });
  it("composes with trims and speed changes, in order", () => {
    const ops: TimeOp[] = [{ op: "trim", start: 1, end: 19 }, cut, { op: "speed", factor: 2 }];
    expect(mapTime(0.5, ops)).toBeNull();
    expect(mapTime(9, ops)).toBe(2.5); // 9 -> 8 -> 5 (3 s cut before) -> 2.5
    expect(mapWindow(2.5, 4, [cut])).toBeNull(); // wholly inside a cut
    expect(mapSpans([{ start: 4, end: 9 }], [cut])).toEqual([{ start: 2, end: 6 }]);
  });
  it("re-times markers, badges, SRT cues and ASS dialogue through a cut", () => {
    expect(retimeMarkers([{ t: 3, label: "a" }, { t: 13, label: "b" }], [cut]).map((m) => m.t)).toEqual([2, 8]);
    expect(retimeBadges([{ from: 6, to: 7, label: "Ctrl+S", kind: "shortcut" }] as never, [cut])).toMatchObject([{ from: 3, to: 4 }]);
    expect(retimeCues([{ start: 6, end: 8, text: "hi" }, { start: 3, end: 4, text: "gone" }], [cut])).toEqual([{ start: 3, end: 5, text: "hi" }]);
    const ass = "[Events]\nDialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,hi\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,gone";
    expect(retimeAss(ass, [cut])).toBe("[Events]\nDialogue: 0,0:00:03.00,0:00:05.00,Default,,0,0,0,,hi");
  });
  it("reads a long Dialogue line without commas in linear time", () => {
    const line = "Dialogue:" + " ".repeat(200_000);
    const started = Date.now();
    expect(retimeAss(line, [cut])).toBe(line);
    // Quadratic matching took about 25 s on this; linear takes milliseconds.
    expect(Date.now() - started).toBeLessThan(500);
    expect(retimeAss("Dialogue:   0,0:00:06.00,0:00:08.00,Default,,0,0,0,,hi", [cut])).toBe("Dialogue:   0,0:00:03.00,0:00:05.00,Default,,0,0,0,,hi");
  });
  it("moves everything later by an intro card's shift (#367)", () => {
    const ops: TimeOp[] = [{ op: "trim", start: 2, end: 12 }, { op: "shift", sec: 3 }];
    expect(mapTime(5, ops)).toBe(6);
    expect(mapTime(1, ops)).toBeNull();
    expect(mapWindow(4, 6, ops)).toEqual([5, 7]);
    expect(retimeMarkers([{ t: 1, label: "a" }, { t: 4, label: "b" }], ops).map((m) => m.t)).toEqual([3, 5]);
    expect(retimeCues([{ start: 4, end: 5, text: "hi" }], ops)).toEqual([{ start: 5, end: 6, text: "hi" }]);
  });
});

describe("pipeline cut_idle (#244)", () => {
  it("cuts the scanned idle stretches, shortens the timeline and records a cut timeOp", () => {
    const plan = planPipeline("in.mp4", "out.mp4", [{ op: "cut_idle" }], SRC, {}, "standard", {
      idle: [{ start: 4, end: 9 }, { start: 15, end: 16 }], // the second is under minIdleSec
    });
    expect(fc(plan.args)).toContain("select='not(between(t,4.4,8.6))'");
    expect(fc(plan.args)).toContain("setpts='(T-(clip(T-4.4,0,4.2)))/TB'");
    expect(fc(plan.args)).toContain("[0:a]asetnsamples=n=256:p=0,aselect=");
    expect(plan.durationSec).toBe(15.8);
    expect(plan.timeOps).toEqual([{ op: "cut", spans: [{ start: 4.4, end: 8.6 }] }]);
  });
  it("maps idle found on the source through an earlier trim and speed change", () => {
    const steps: PipelineStep[] = [{ op: "trim", start: 2, end: 20 }, { op: "speed", factor: 2 }, { op: "cut_idle", minIdleSec: 1, keepSec: 0 }];
    const plan = planPipeline("in.mp4", "out.mp4", steps, SRC, {}, "standard", { idle: [{ start: 6, end: 10 }] });
    expect(plan.timeOps.at(-1)).toEqual({ op: "cut", spans: [{ start: 2, end: 4 }] });
    expect(plan.durationSec).toBe(7);
  });
  it("re-times keystroke badges after the cut", () => {
    const steps: PipelineStep[] = [{ op: "cut_idle", keepSec: 0 }, { op: "keystroke_overlay" }];
    const badges = [{ from: 10, to: 11, label: "Ctrl+S", kind: "shortcut" }] as never;
    const plan = planPipeline("in.mp4", "out.mp4", steps, SRC, {}, "standard", {
      idle: [{ start: 2, end: 6 }],
      keystrokes: { 1: { badges, fontFile: "f.ttf", textFiles: { "Ctrl+S": "t.txt" } } },
    });
    expect(fc(plan.args)).toMatch(/between\(t,6,7\)/);
  });
  it("allows one cut_idle, and notes when nothing is idle", () => {
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "cut_idle" }, { op: "cut_idle" }], SRC, {}, "standard", { idle: [] })).toThrow(/at most one/);
    const plan = planPipeline("in.mp4", "o.mp4", [{ op: "cut_idle" }], SRC, {}, "standard", { idle: [] });
    expect(plan.summary[0]).toMatch(/nothing cut/);
    expect(plan.durationSec).toBe(20);
  });
});

describe("pipeline audio and burn_subtitles (#244)", () => {
  it("asks for probes in step order, then plans with their results", () => {
    const steps: PipelineStep[] = [{ op: "speed", factor: 2 }, { op: "audio", denoise: "light", normalize: "podcast" }];
    const first = planPipeline("in.mp4", "o.mp4", steps, SRC);
    expect(first.pending.map((p) => p.kind)).toEqual(["noisefloor", "loudness"]);
    expect(first.pending[0]?.audio).toEqual(["atempo=2"]);
    const loud = { input_i: -30, input_tp: -10, input_lra: 5, input_thresh: -40, target_offset: 0.2 };
    const done = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { audio: { 1: { floorDb: -60, loudness: loud } } });
    expect(done.pending).toEqual([]);
    expect(fc(done.args)).toContain("afftdn=nr=6:nf=-55,loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=-30");
    expect(fc(done.args)).toContain("linear=true,aresample=48000[aout]");
  });
  it("filters audio even when no step touches the picture, and skips a silent source", () => {
    const plan = planPipeline("in.mp4", "o.mp4", [{ op: "audio", normalize: "youtube" }], SRC);
    expect(fc(plan.args)).toMatch(/^\[0:a\]loudnorm=I=-14/);
    expect(plan.args).toContain("0:v");
    expect(plan.args).toContain("[aout]");
    const mute = planPipeline("in.mp4", "o.mp4", [{ op: "audio", normalize: "youtube" }], { ...SRC, hasAudio: false });
    expect(mute.summary[0]).toMatch(/no audio; skipped/);
    const silent = planPipeline("in.mp4", "o.mp4", [{ op: "audio", normalize: "youtube" }], SRC, {}, "standard", { audio: { 0: { silent: true } } });
    expect(silent.pending).toEqual([]);
    expect(silent.args).not.toContain("-filter_complex");
  });
  it("builds probe args that hear the audio as it reaches the step", () => {
    const steps: PipelineStep[] = [{ op: "trim", start: 3, end: 9 }, { op: "cut_idle" }, { op: "audio", normalize: "youtube" }];
    const plan = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { idle: [{ start: 4, end: 8 }] });
    const p = plan.pending[0]!;
    const args = probeArgs(buildLoudnessMeasureArgs("in.mp4", loudnessTarget("youtube")), p);
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-i") + 2)).toEqual(["-ss", "3", "-t", "6", "-i", "in.mp4"]);
    expect(args[args.indexOf("-af") + 1]).toMatch(/^asetnsamples=n=256:p=0,aselect=.*,asetpts=N\/SR\/TB,volume=.*,loudnorm=I=-14/);
  });
  it("burns subtitles from a prepared file, keeps .ass styling, and skips an empty transcript", () => {
    const plan = planPipeline("in.mp4", "o.mp4", [{ op: "burn_subtitles", transcribe: true, style: "social" }], SRC);
    expect(plan.pending[0]?.kind).toBe("transcribe");
    const done = planPipeline("in.mp4", "o.mp4", [{ op: "burn_subtitles", subtitles: "a.ass" }], SRC, {}, "standard", {
      subtitles: { 0: "s0.ass" },
      fontsDir: "fonts",
    });
    expect(fc(done.args)).toContain("subtitles=filename=s0.ass:fontsdir=fonts[p0]");
    const empty = planPipeline("in.mp4", "o.mp4", [{ op: "burn_subtitles", transcribe: true }], SRC, {}, "standard", { subtitles: { 0: "" } });
    expect(empty.summary[0]).toMatch(/skipped/);
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "burn_subtitles" }], SRC)).toThrow(/subtitles \(a path\) or transcribe/);
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "burn_subtitles", transcribe: true }], { ...SRC, hasAudio: false })).toThrow(/needs audio/);
  });
});

describe("pipeline transcript sidecar (#256)", () => {
  const cues = [{ start: 2, end: 4, text: "first" }, { start: 10, end: 12, text: "second" }];
  const subtitles = { 1: "s1.srt" };
  it("moves a transcript made at burn_subtitles through a later speed step onto the output's timeline", () => {
    const steps: PipelineStep[] = [{ op: "trim", start: 0, end: 20 }, { op: "burn_subtitles", transcribe: true }, { op: "speed", factor: 2 }];
    const plan = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { subtitles });
    expect(plan.durationSec).toBe(10);
    // One timing change (the trim) came before the burn step; the speed after it halves the cues.
    expect(sidecarCues(cues, plan.timeOps, 1)).toEqual([{ start: 1, end: 2, text: "first" }, { start: 5, end: 6, text: "second" }]);
  });
  it("closes up a later cut_idle, and leaves the cues alone with nothing after the step", () => {
    const steps: PipelineStep[] = [{ op: "speed", factor: 1 }, { op: "burn_subtitles", transcribe: true }, { op: "cut_idle", keepSec: 0 }];
    const plan = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { subtitles, idle: [{ start: 5, end: 8 }] });
    expect(sidecarCues(cues, plan.timeOps, 1)).toEqual([{ start: 2, end: 4, text: "first" }, { start: 7, end: 9, text: "second" }]);
    expect(sidecarCues(cues, plan.timeOps, plan.timeOps.length)).toEqual(cues);
  });
});

describe("pipeline zoom follow clicks (#244)", () => {
  const clicks = { 2: [{ t: 10, x: 200, y: 100 }, { t: 1, x: 5, y: 5 }] };
  it("moves logged clicks through earlier crops, scales and cuts before planning", () => {
    const steps: PipelineStep[] = [{ op: "crop", x: 100, y: 50, width: 200, height: 150 }, { op: "cut_idle", keepSec: 0 }, { op: "zoom", follow: "clicks" }];
    const plan = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { idle: [{ start: 3, end: 7 }], clicks });
    // (200,100) -> (100,50) in the crop; t 10 -> 6 after the 4 s cut; the click at (5,5) is cropped away.
    expect(plan.summary.at(-1)).toBe("zoom 2 keyframe(s) from 1 click(s)");
    expect(fc(plan.args)).toMatch(/zoompan/);
  });
  it("refuses clicks after a reframe, and skips when no click falls in the video", () => {
    expect(() =>
      planPipeline("in.mp4", "o.mp4", [{ op: "reframe", aspect: "1:1" }, { op: "scale", width: 100 }, { op: "zoom", follow: "clicks" }], SRC, {}, "standard", { clicks }),
    ).toThrow(/before reframe/);
    const plan = planPipeline("in.mp4", "o.mp4", [{ op: "trim", start: 15, end: 20 }, { op: "scale", width: 160 }, { op: "zoom", follow: "clicks" }], SRC, {}, "standard", { clicks });
    expect(plan.summary.at(-1)).toMatch(/no clicks.*skipped/);
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "zoom" }], SRC)).toThrow(/needs keyframes/);
  });
});

describe("pipeline zoom highlightClicks (#499)", () => {
  const view = { t: 1, x: 0, y: 0, width: 160, height: 120 };
  it("rings the clicks it follows, before the zoom, with labels of its own step", () => {
    const steps: PipelineStep[] = [{ op: "scale", width: 320 }, { op: "zoom", follow: "clicks", highlightClicks: true }];
    const graph = fc(planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { clicks: { 1: [{ t: 2, x: 100, y: 80 }, { t: 5, x: 30, y: 40 }] } }).args);
    expect(graph).toContain("color=c=#FF4545");
    expect(graph).toMatch(/setpts=PTS\+2\/TB\[p1ring0\]/);
    expect(graph).toMatch(/\[p0\]\[p1ring0\]overlay=[^;]*\[p1r0\];/);
    // The zoom reads the ringed picture, so the rings move with it.
    expect(graph).toMatch(/\[p1rings\]fps=30,split=\d+\[p1zs0\]/);
    expect(graph).toMatch(/\[p1zs\d+\]trim=[^;]*zoompan[^;]*\[p1zp\d+\]/);
    expect(graph).toMatch(/concat=n=\d+:v=1:a=0\[p1\]/);
  });
  it("rings clicks with given keyframes too, in the step's pixels and time, in the asked colour", () => {
    const steps: PipelineStep[] = [{ op: "trim", start: 1, end: 9 }, { op: "crop", x: 100, y: 50, width: 200, height: 150 }, { op: "zoom", keyframes: [view], highlightClicks: true, highlightColor: "#FFB454" }];
    const plan = planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", { clicks: { 2: [{ t: 3, x: 220, y: 110 }, { t: 15, x: 220, y: 110 }, { t: 4, x: 5, y: 5 }] } });
    // Of three logged clicks, one is after the trim and one outside the crop.
    expect(plan.summary.at(-1)).toBe("zoom 1 keyframe(s), 1 click ring(s)");
    const graph = fc(plan.args);
    expect(graph).toContain("color=c=#FFB454");
    expect(graph).toMatch(/setpts=PTS\+2\/TB\[p2ring0\]/);
    // (220,110) is (120,60) in the crop; a 200x150 frame's ring is 40 px, centred there.
    expect(graph).toContain("overlay=x=100:y=40:eof_action=pass[p2rings]");
  });
  it("draws nothing without the option, or when no click lands in the frame", () => {
    const clicks = { 0: [{ t: 2, x: 100, y: 80 }] };
    expect(fc(planPipeline("in.mp4", "o.mp4", [{ op: "zoom", keyframes: [view] }], SRC, {}, "standard", { clicks }).args)).not.toContain("ring");
    const none = planPipeline("in.mp4", "o.mp4", [{ op: "zoom", keyframes: [view], highlightClicks: true }], SRC, {}, "standard", { clicks: { 0: [{ t: 2, x: 999, y: 1 }] } });
    expect(none.summary.at(-1)).toBe("zoom 1 keyframe(s)");
    expect(fc(none.args) + none.args.join(" ")).not.toContain("ring");
  });
  it("refuses rings after the frame has moved, a bad colour, and too many clicks", () => {
    const zoom: PipelineStep = { op: "zoom", keyframes: [view], highlightClicks: true };
    const clicks = { 1: [{ t: 2, x: 100, y: 80 }] };
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "reframe", aspect: "1:1" }, zoom], SRC, {}, "standard", { clicks })).toThrow(/step 2: zoom highlightClicks must come before reframe/);
    expect(() => planPipeline("in.mp4", "o.mp4", [{ ...zoom, highlightColor: "not a colour" }], SRC, {}, "standard", { clicks: { 0: clicks[1] } })).toThrow(/highlightColor/);
    const many = Array.from({ length: 201 }, (_, k) => ({ t: 1 + k * 0.05, x: 100, y: 80 }));
    expect(() => planPipeline("in.mp4", "o.mp4", [zoom], SRC, {}, "standard", { clicks: { 0: many } })).toThrow(/201 clicks is more than 200 rings/);
  });
});

describe("recipes (#244)", () => {
  const full = { hasAudio: true, hasClicks: true, transcribeBlocker: null };
  it("expands each recipe to pipeline steps", () => {
    expect(recipeSteps("pr_demo", full).steps).toEqual([
      { op: "cut_idle" },
      { op: "zoom", follow: "clicks" },
      { op: "export_gif", maxBytes: PR_DEMO_MAX_BYTES },
    ]);
    expect(recipeSteps("tutorial", full).steps.map((s) => s.op)).toEqual(["cut_idle", "zoom", "audio", "burn_subtitles", "export_preset"]);
    expect(recipeSteps("social_reel", full).steps.map((s) => s.op)).toEqual(["cut_idle", "zoom", "audio", "reframe", "burn_subtitles", "export_preset"]);
  });
  it("leaves out what the input cannot support, with a note", () => {
    const r = recipeSteps("tutorial", { hasAudio: true, hasClicks: false, transcribeBlocker: "no whisper model." });
    expect(r.steps.map((s) => s.op)).toEqual(["cut_idle", "audio", "export_preset"]);
    expect(r.notes.join(" ")).toMatch(/zoom left out.*captions left out: no whisper model/);
    expect(recipeSteps("tutorial", { hasAudio: false, hasClicks: true, transcribeBlocker: null }).steps.map((s) => s.op)).toEqual(["cut_idle", "zoom", "export_preset"]);
  });
  it("lets caller steps replace same-op steps and the export, putting a trim first and the rest before the export", () => {
    const base = recipeSteps("tutorial", full).steps;
    const out = applyOverrides(base, [
      { op: "cut_idle", minIdleSec: 4 },
      { op: "trim", start: 1, end: 9 },
      { op: "export_gif", maxBytes: 5_000_000 },
    ]);
    expect(out[0]).toEqual({ op: "trim", start: 1, end: 9 });
    expect(out[1]).toEqual({ op: "cut_idle", minIdleSec: 4 });
    expect(out.at(-1)).toEqual({ op: "export_gif", maxBytes: 5_000_000 });
    expect(applyOverrides(base, [{ op: "scale", width: 640 }]).at(-2)).toEqual({ op: "scale", width: 640 });
    expect(out).toHaveLength(base.length + 1);
  });
  it("puts an overlay that avoids clicks ahead of the recipe's zoom, and a plain one after (#619)", () => {
    const base = recipeSteps("pr_demo", { hasAudio: false, hasClicks: true, transcribeBlocker: null }).steps;
    const avoid = { op: "overlay" as const, layers: [{ file: "cam.png", avoid: true }] };
    const plain = { op: "overlay" as const, layers: [{ file: "logo.png" }] };
    const ops = applyOverrides(base, [avoid]).map((s) => s.op);
    expect(ops.indexOf("overlay")).toBeLessThan(ops.indexOf("zoom"));
    const later = applyOverrides(base, [plain]).map((s) => s.op);
    expect(later.indexOf("overlay")).toBeGreaterThan(later.indexOf("zoom"));
  });

  it("adds title cards to a recipe before its export, with music after them (#367)", () => {
    const base = recipeSteps("tutorial", full).steps;
    const out = applyOverrides(base, [{ op: "music", music: "bed.mp3" }, { op: "title_card", text: "Intro" }]);
    expect(out.slice(-3).map((s) => s.op)).toEqual(["title_card", "music", "export_preset"]);
  });

  // #251: redact, crop and cursor are in source pixels and time, so they go
  // ahead of the recipe's cut_idle, zoom and reframe (after any trim).
  const redact: PipelineStep = { op: "redact", regions: [{ x: 100, y: 100, width: 60, height: 30, start: 12, end: 16 }] };
  const cursorPlan = { path: [{ t: 0, x: 10, y: 10 }, { t: 15, x: 200, y: 150 }], visible: [[0, Infinity]] as Array<[number, number]>, clicks: [{ t: 9, x: 120, y: 80 }] };
  const plan = (asked: PipelineStepInput[]) => {
    const steps: PipelineStep[] = asked.map((s) => (s.op === "redact" ? { ...s, regions: s.regions ?? [] } : s));
    const at = (op: PipelineStep["op"]) => steps.findIndex((s) => s.op === op);
    const clickAt = steps.findIndex((s) => s.op === "zoom" && s.follow === "clicks");
    const cursorAt = at("cursor");
    return planPipeline("in.mp4", "o.mp4", steps, SRC, {}, "standard", {
      idle: [{ start: 3, end: 8 }],
      ...(clickAt !== -1 && { clicks: { [clickAt]: [{ t: 10, x: 200, y: 100 }] } }),
      ...(cursorAt !== -1 && { cursor: { [cursorAt]: { plan: cursorPlan, sprite: "arrow.png", commandsFile: "c.cmd" } } }),
    });
  };
  for (const recipe of ["pr_demo", "tutorial", "social_reel"] as const) {
    for (const hasClicks of [true, false]) {
      it(`${recipe} ${hasClicks ? "with" : "without"} clicks plans with a redact and a cursor override (#251)`, () => {
        const base = recipeSteps(recipe, { ...full, hasClicks }).steps;
        for (const extra of [redact, { op: "cursor" } as PipelineStep]) {
          const steps = applyOverrides(base, [extra]);
          expect(steps[0]).toEqual(extra);
          expect(steps.slice(1)).toEqual(base);
          expect(() => plan(steps)).not.toThrow();
        }
        // Both at once, after a trim, in the caller's order.
        const trim: PipelineStep = { op: "trim", start: 1, end: 18 };
        const both = applyOverrides(base, [{ op: "cursor" }, redact, trim, { op: "crop", x: 0, y: 0, width: 300, height: 220 }]);
        expect(both.slice(0, 4).map((s) => s.op)).toEqual(["trim", "cursor", "redact", "crop"]);
        expect(() => plan(both)).not.toThrow();
      });
    }
  }
  it("a social_reel redact covers the source region before the 9:16 reframe and the idle cut (#251)", () => {
    const steps = applyOverrides(recipeSteps("social_reel", { ...full, hasAudio: false, hasClicks: false }).steps, [redact]);
    expect(steps.map((s) => s.op)).toEqual(["redact", "cut_idle", "reframe", "export_preset"]);
    const f = fc(plan(steps).args);
    // The box is drawn on the 320x240 source at (100,100), 12-16 s, before any cut or reframe.
    expect(f.indexOf("drawbox")).toBeGreaterThan(-1);
    expect(f).toMatch(/drawbox=x=\d+:y=\d+/);
    expect(f.indexOf("drawbox")).toBeLessThan(f.indexOf("select"));
    expect(f).toMatch(/between\(t,12,16\)/);
  });
});
