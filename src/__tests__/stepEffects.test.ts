// The step effects table (#479) has to agree with what the planner does: a
// step it calls clock-changing records a time op, and one it says moves the
// content leaves the planner with no source-to-frame geometry.
import { describe, it, expect } from "vitest";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { movesContent, retimes, stepEffect, STILL_OPS } from "../utils/stepEffects.js";
import { secretsFrame } from "../utils/pipelineRun.js";

const SRC = { width: 1280, height: 720, fps: 30, durationSec: 20, hasAudio: true };
const plan = (steps: PipelineStep[]) =>
  planPipeline("in.mp4", "out.mp4", steps, SRC, {}, "standard", { idle: [{ start: 4, end: 9 }] });

const SAMPLES: PipelineStep[] = [
  { op: "trim", start: 1, end: 10 },
  { op: "cut", ranges: [{ start: 2, end: 3 }] },
  { op: "speed", factor: 2 },
  { op: "cut_idle" },
  { op: "freeze", at: 2, duration: 1 },
  { op: "reverse", start: 2, end: 4 },
  { op: "fps", fps: 24 },
  { op: "crop", x: 10, y: 20, width: 640, height: 360 },
  { op: "scale", width: 640 },
  { op: "reframe", aspect: "9:16" },
  { op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 640, height: 360 }] },
  { op: "backdrop" },
  { op: "transform", rotate: 180 },
  { op: "enhance", stabilize: true },
  { op: "enhance", sharpen: 1 },
  { op: "color", preset: "warm" },
] as PipelineStep[];

describe("step effects table (#479)", () => {
  it.each(SAMPLES.map((s) => [s.op, s] as const))("agrees with the planner on %s", (_op, step) => {
    const p = plan([step]);
    const e = stepEffect(step);
    // reverse "replace" plays its range backward without moving any time
    // outside it: the planner records nothing, but a source time inside the
    // range still cannot be followed, so the table keeps it as "other".
    const reorderOnly = step.op === "reverse" && (step.mode ?? "replace") === "replace";
    expect(p.timeOps.length > 0, "time ops").toBe(e.clock !== "none" && !reorderOnly);
    expect(p.geometry === null, "geometry dropped").toBe(e.frame === "moves");
  });

  it("agrees with secretsFrame: it follows crops and scales, and refuses what moves the content", () => {
    for (const step of SAMPLES) {
      const run = () => secretsFrame([step], 2, SRC);
      if (movesContent(step)) expect(run, step.op).toThrow(/put a redact with secrets before/);
      else expect(run, step.op).not.toThrow();
    }
  });

  it("marks enhance as moving the content only when it stabilizes", () => {
    expect(movesContent({ op: "enhance", stabilize: true } as PipelineStep)).toBe(true);
    expect(movesContent({ op: "enhance", sharpen: 1 } as PipelineStep)).toBe(false);
  });

  it("counts every title card as changing the clock, intro or outro", () => {
    expect(retimes({ op: "title_card", text: "Hi" } as PipelineStep)).toBe(true);
    expect(retimes({ op: "title_card", text: "Bye", at: "outro" } as PipelineStep)).toBe(true);
    expect(retimes({ op: "fps", fps: 24 } as PipelineStep)).toBe(false);
  });

  it("keeps the still-image ops a timeline accepted before", () => {
    expect([...STILL_OPS].sort()).toEqual(
      ["text", "callout", "overlay", "color", "fade", "crop", "scale", "reframe", "backdrop", "zoom", "transform", "enhance", "redact", "title_card"].sort(),
    );
  });
});
