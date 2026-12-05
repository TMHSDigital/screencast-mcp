/** #403: apply a saved edit spec to a new take. */
import { describe, it, expect } from "vitest";
import { retargetSteps } from "../utils/editSpec.js";
import type { PipelineStepInput } from "../utils/pipelineStep.js";

const SRC = { durationSec: 20, width: 640, height: 360 };
const STEPS: PipelineStepInput[] = [
  { op: "trim", start: 2, end: 18 },
  { op: "redact", regions: [{ x: 10, y: 10, width: 100, height: 40 }] },
  { op: "zoom", follow: "clicks" },
  { op: "callout", items: [{ type: "box", x: 0, y: 0, width: 50, height: 50, start: 1, end: 3 }] as never },
  { op: "backdrop", preset: "aurora" } as never,
  { op: "export_preset", platform: "youtube" } as never,
];

describe("retargetSteps", () => {
  it("keeps every step in all mode and warns that times and positions were copied", () => {
    const r = retargetSteps(STEPS, "all", SRC);
    expect(r.steps).toEqual(STEPS);
    expect(r.warnings[0]).toMatch(/copied the steps' times and positions/);
  });
  it("keeps only the house style in style mode and says what it left out", () => {
    const r = retargetSteps(STEPS, "style", SRC);
    expect(r.steps.map((s) => s.op)).toEqual(["zoom", "backdrop", "export_preset"]);
    expect(r.warnings[0]).toBe("retarget style left out the steps tied to the first take: trim, redact, callout.");
  });
  it("keeps a secrets-only redact and a whole-video speed in style mode", () => {
    const r = retargetSteps([{ op: "redact", secrets: true }, { op: "speed", factor: 2 }, { op: "speed", segments: [{ start: 1, end: 2, factor: 2 }] }], "style", SRC);
    expect(r.steps).toEqual([{ op: "redact", secrets: true }, { op: "speed", factor: 2 }]);
  });
  it("fails clearly when a time is past the new take's end", () => {
    expect(() => retargetSteps(STEPS, "all", { ...SRC, durationSec: 10 })).toThrow(/step 1 \(trim\) uses end 18s, past the end of the new source \(10s\)/);
  });
  it("fails clearly when a box is outside the new take's frame", () => {
    expect(() => retargetSteps(STEPS, "all", { ...SRC, width: 100 })).toThrow(/step 2 \(redact\) has a 100x40 box at 10,10, outside the new source's 100x360 frame/);
  });
  it("stops checking times once the clock changes, and boxes once the frame does", () => {
    const steps: PipelineStepInput[] = [{ op: "speed", factor: 0.5 }, { op: "trim", start: 30 }];
    expect(retargetSteps(steps, "all", SRC).steps).toHaveLength(2);
    const framed: PipelineStepInput[] = [{ op: "scale", width: 1920 }, { op: "redact", regions: [{ x: 1000, y: 0, width: 100, height: 40 }] }];
    expect(retargetSteps(framed, "all", SRC).steps).toHaveLength(2);
  });
  it("does not treat overlay layers or their kenBurns crops as frame boxes (#487)", () => {
    const layer = {
      file: "photo.jpg", x: 600, y: 0, width: 400, height: 300, start: 1, end: 4,
      kenBurns: { from: { x: 0, y: 0, width: 4000, height: 3000 }, to: { x: 1000, y: 500, width: 2500, height: 1800 } },
    };
    const steps = [{ op: "overlay", layers: [layer] }] as unknown as PipelineStepInput[];
    expect(retargetSteps(steps, "all", SRC).steps).toEqual(steps);
    // Its times are still checked.
    expect(() => retargetSteps(steps, "all", { ...SRC, durationSec: 2 })).toThrow(/step 1 \(overlay\) uses end 4s/);
  });
});
