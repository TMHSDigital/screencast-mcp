/**
 * The pipeline tool's phases (#368), each on its own: no ffmpeg runs here.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChapters, checkSteps, mapBox, resolveSecrets, secretsFrame, writeSidecars, type PipelineRequest } from "../utils/pipelineRun.js";
import type { PipelinePlan } from "../utils/pipeline.js";
import type { PipelineStepInput } from "../utils/pipelineStep.js";

const dir = mkdtempSync(join(tmpdir(), "sc-pipeline-run-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const input = join(dir, "in.mp4");
writeFileSync(input, "");

function request(steps: PipelineStepInput[]): PipelineRequest {
  return {
    input,
    info: { durationSec: 20, width: 320, height: 240, fps: 30, audioCodec: null } as PipelineRequest["info"],
    src: { width: 320, height: 240, fps: 30, durationSec: 20, hasAudio: false },
    steps,
    quality: "standard",
    chapters: false,
    output: join(dir, "out.mp4"),
    srtPath: join(dir, "out.srt"),
    gif: false,
    timeoutMs: 1000,
    warnings: [],
  };
}

const box = { x: 1, y: 2, width: 30, height: 20 };

describe("resolveSecrets", () => {
  it("passes a redact with regions through, typed with its regions", async () => {
    const req = request([{ op: "trim", start: 1 }, { op: "redact", regions: [box] }]);
    const steps = await resolveSecrets(req, false);
    expect(steps).toEqual([{ op: "trim", start: 1 }, { op: "redact", regions: [box] }]);
    expect(req.warnings).toEqual([]);
  });

  it("refuses a redact with neither regions nor secrets", async () => {
    await expect(resolveSecrets(request([{ op: "redact" }]), false)).rejects.toThrow("step 1: redact needs regions");
  });

  it("refuses a secret scan after speed or cut_idle (it scans the source's clock)", async () => {
    const req = request([{ op: "speed", factor: 2 }, { op: "redact", secrets: true }]);
    await expect(resolveSecrets(req, true)).rejects.toThrow("step 2: put a redact with secrets before speed, cut_idle");
  });

  it("refuses a secret scan after cut (it scans the source's clock, #442)", async () => {
    const req = request([{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", secrets: true }]);
    await expect(resolveSecrets(req, true)).rejects.toThrow("step 2: put a redact with secrets before speed, cut_idle, cut, freeze and reverse");
    await expect(resolveSecrets(req, false)).rejects.toThrow("step 2: put a redact with secrets before speed, cut_idle, cut");
  });

  it("refuses a tracked region after cut (it tracks on the source's clock, #442)", async () => {
    const req = request([{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", regions: [{ ...box, track: "motion" }] }]);
    await expect(resolveSecrets(req, false)).rejects.toThrow("step 2: put a redact with track before speed, cut_idle, cut, freeze and reverse");
  });

  it("still accepts a secret scan before cut (#442)", async () => {
    const req = request([{ op: "redact", secrets: true }, { op: "cut", ranges: [{ start: 2, end: 5 }] }]);
    const steps = await resolveSecrets(req, true);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toEqual({ op: "cut", ranges: [{ start: 2, end: 5 }] });
  });

  it("a dry run skips the scan, warns, and keeps the redact with a placeholder region (#384)", async () => {
    const req = request([{ op: "redact", secrets: true }, { op: "scale", width: 160 }]);
    const steps = await resolveSecrets(req, true);
    expect(steps).toEqual([{ op: "redact", secrets: true, regions: [{ x: 0, y: 0, width: 2, height: 2 }] }, { op: "scale", width: 160 }]);
    expect(req.warnings).toEqual(["Step 1: the secret scan runs when rendering, not in a dry run."]);
  });

  it("a dry run of a secrets-only redact still plans it (#384)", async () => {
    const steps = await resolveSecrets(request([{ op: "redact", secrets: true }]), true);
    expect(steps).toHaveLength(1);
  });

  it("refuses a secret scan after reframe or backdrop (#384)", async () => {
    await expect(resolveSecrets(request([{ op: "reframe", aspect: "9:16" }, { op: "redact", secrets: true }]), true)).rejects.toThrow(
      "step 2: put a redact with secrets before reframe",
    );
    await expect(resolveSecrets(request([{ op: "backdrop" }, { op: "redact", secrets: true }]), true)).rejects.toThrow(
      "step 2: put a redact with secrets before backdrop",
    );
  });

  it("keeps the request's steps as asked (for the edit spec)", async () => {
    const asked: PipelineStepInput[] = [{ op: "redact", secrets: true, regions: [box] }];
    const req = request(asked);
    await resolveSecrets(req, true);
    expect(req.steps).toBe(asked);
    expect(asked[0]).toEqual({ op: "redact", secrets: true, regions: [box] });
  });
});

describe("secretsFrame and mapBox (#384)", () => {
  const src = { width: 1920, height: 1080 };
  const token = { x: 1500, y: 900, width: 100, height: 20 };

  it("maps a source box through an earlier crop", () => {
    const frame = secretsFrame([{ op: "crop", x: 960, y: 540, width: 960, height: 540 }], 2, src);
    expect(frame.width).toBe(960);
    expect(mapBox(token, frame)).toEqual({ x: 540, y: 360, width: 100, height: 20 });
  });

  it("maps a source box through an earlier scale", () => {
    const frame = secretsFrame([{ op: "scale", width: 960 }], 2, src);
    expect(frame.height).toBe(540);
    expect(mapBox(token, frame)).toEqual({ x: 750, y: 450, width: 50, height: 10 });
  });

  it("maps through a crop then a scale, and clips at the frame edge", () => {
    const frame = secretsFrame([{ op: "crop", x: 0, y: 0, width: 1560, height: 1080 }, { op: "scale", width: 780 }], 3, src);
    expect(mapBox(token, frame)).toEqual({ x: 750, y: 450, width: 30, height: 10 });
  });

  it("drops a box the crop cut away", () => {
    const frame = secretsFrame([{ op: "crop", x: 0, y: 0, width: 960, height: 540 }], 2, src);
    expect(mapBox(token, frame)).toBeNull();
  });

  it("leaves boxes alone with no geometry before the redact", () => {
    expect(mapBox(token, secretsFrame([{ op: "trim", start: 1 }], 2, src))).toEqual(token);
  });
});

describe("checkSteps", () => {
  it("refuses a backdrop image that does not exist", () => {
    expect(() => checkSteps([{ op: "backdrop", image: join(dir, "missing.png") }], input)).toThrow("step 1: background image not found");
  });

  it("zoom follow: clicks needs the input's event log", () => {
    expect(() => checkSteps([{ op: "trim", start: 0 }, { op: "zoom", follow: "clicks" }], input)).toThrow("step 2: no event log at");
  });

  it("returns no clicks when no step follows them", () => {
    expect(checkSteps([{ op: "scale", width: 100 }, { op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 100, height: 100 }] }], input)).toEqual({});
  });
});

const plan = (over: Partial<PipelinePlan>): PipelinePlan =>
  ({ args: [], summary: [], pending: [], timeOps: [], files: [], width: 320, height: 240, durationSec: 10, geometry: null, ...over }) as PipelinePlan;

describe("addChapters", () => {
  it("a GIF result keeps the plan and warns: it cannot hold chapters", async () => {
    const req = request([{ op: "export_gif" }]);
    const p = plan({ gif: {} as PipelinePlan["gif"] });
    const r = await addChapters(p, () => {
      throw new Error("must not re-plan");
    }, req, dir, true);
    expect(r).toEqual({ plan: p, chapters: [], markers: [] });
    expect(req.warnings).toEqual(["chapters: a GIF/WebP cannot hold chapters; none written."]);
  });
});

describe("writeSidecars", () => {
  it("writes nothing when there is no transcript, marker or input sidecar", () => {
    const req = request([{ op: "scale", width: 160 }]);
    expect(writeSidecars(req, plan({}), undefined, [])).toEqual({});
    expect(req.warnings).toEqual([]);
  });

  it("does not write markers over the input's own when the output shares its base name (#394)", () => {
    const req = { ...request([{ op: "trim", start: 1, end: 5 }]), output: join(dir, "in.mkv"), srtPath: join(dir, "in.srt") };
    const markers = join(dir, "in.markers.json");
    writeFileSync(markers, "original");
    const res = writeSidecars(req, plan({}), undefined, [{ t: 1, label: "x", at: "2026-01-01T00:00:00Z" }]);
    expect(res.markersPath).toBeUndefined();
    expect(readFileSync(markers, "utf8")).toBe("original");
    expect(req.warnings.join(" ")).toMatch(/base name/);
  });
});
