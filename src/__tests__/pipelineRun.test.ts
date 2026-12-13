/**
 * The pipeline tool's phases (#368), each on its own: no ffmpeg runs here.
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The secret scan and the tracker run ffmpeg: stand-ins return what a test
// sets, on the source's clock (or the scanned range's), and record the call.
const scan = vi.hoisted(() => ({
  hits: [] as Array<{ x: number; y: number; width: number; height: number; start: number; end: number }>,
  opts: null as { range?: { start: number; duration: number } } | null,
  tracked: [] as Array<{ start?: number; end?: number }>,
  path: [] as Array<{ t: number; x: number; y: number }>,
}));
vi.mock("../utils/ocrScan.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ocrScan.js")>()),
  scanVideoFrames: async (_input: string, opts: { range?: { start: number; duration: number } }) => {
    scan.opts = opts;
    return {};
  },
  scanMatches: () => ({ redactRegions: scan.hits }),
  // The one secret scan (#576): the window it was asked for, and the hits.
  scanSecrets: async (_input: string, opts: { range?: { start: number; duration: number } }) => {
    scan.opts = opts;
    return { regions: scan.hits, step: 1, extraRead: 0 };
  },
}));
vi.mock("../utils/track.js", async (orig) => ({
  ...(await orig<typeof import("../utils/track.js")>()),
  trackRegions: async (_input: string, regions: Array<{ start?: number; end?: number }>) => {
    scan.tracked = regions;
    return regions.map(() => scan.path);
  },
}));

import { addChapters, checkSteps, clockOps, mapBox, prepareAssets, resolveSecrets, secretsFrame, unmapTime, writeSidecars, type PipelineRequest } from "../utils/pipelineRun.js";
import { bundledFontPath } from "../utils/fonts.js";
import { planPipeline, type PipelinePlan } from "../utils/pipeline.js";
import { followSteps } from "../utils/pipelineExec.js";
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

describe("clicks after a secret scan that finds nothing (#554)", () => {
  it("stay with their zoom step when the empty redact is dropped", async () => {
    writeFileSync(`${input}.events.jsonl`, `${JSON.stringify({ t: 2, type: "down", x: 100, y: 80, inFrame: true, button: "left" })}\n`);
    try {
      scan.hits = [];
      const req = request([{ op: "redact", secrets: true }, { op: "zoom", follow: "clicks" }]);
      const checked = checkSteps(req.steps, input);
      expect(Object.keys(checked)).toEqual(["1"]);
      const steps = await resolveSecrets(req, false);
      expect(steps.map((s) => s.op)).toEqual(["zoom"]);
      const clicks = followSteps(checked, req.steps, steps);
      expect(clicks).toEqual({ 0: checked[1] });
      // Keyed by the old position, the zoom (now step 1) found no clicks.
      expect(() => planPipeline(input, req.output, steps, req.src, {}, "standard", { clicks: checked })).toThrow(/missing clicks/);
      expect(() => planPipeline(input, req.output, steps, req.src, {}, "standard", { clicks })).not.toThrow();
    } finally {
      rmSync(`${input}.events.jsonl`, { force: true });
    }
  });

  it("drop a step's value when the step itself is gone", () => {
    const a = { op: "a" };
    const b = { op: "b" };
    expect(followSteps({ 0: "x", 1: "y" }, [a, b], [b])).toEqual({ 0: "y" });
  });
});

describe("a redact that reads the source after a cut (#442)", () => {
  const token = { x: 10, y: 20, width: 40, height: 10 };
  const secretRegions = async (steps: PipelineStepInput[], hits: typeof scan.hits) => {
    scan.hits = hits;
    scan.opts = null;
    const out = await resolveSecrets(request(steps), false);
    const redact = out.find((s) => s.op === "redact");
    return redact?.op === "redact" ? redact.regions : [];
  };

  it("blurs a secret found after the cut on the post-cut clock", async () => {
    const regions = await secretRegions(
      [{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", secrets: true }],
      [{ ...token, start: 8, end: 12 }],
    );
    expect(regions).toEqual([{ ...token, start: 5, end: 9 }]);
  });

  it("leaves a hit before the cut alone, shortens one across it, and drops one inside it", async () => {
    const regions = await secretRegions(
      [{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", secrets: true, regions: [box] }],
      [
        { ...token, start: 0, end: 1.5 },
        { ...token, start: 1, end: 6 },
        { ...token, start: 3, end: 4 },
      ],
    );
    expect(regions).toEqual([box, { ...token, start: 0, end: 1.5 }, { ...token, start: 1, end: 3 }]);
  });

  it("drops a redact whose only hit was cut away", async () => {
    scan.hits = [{ ...token, start: 3, end: 4.5 }];
    const steps = await resolveSecrets(request([{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", secrets: true }]), false);
    expect(steps).toEqual([{ op: "cut", ranges: [{ start: 2, end: 5 }] }]);
  });

  it("scans the window the trims before the cut keep, then maps through the cut and a later trim", async () => {
    // Scan times are on the scanned range's clock (source 4-16 s).
    const regions = await secretRegions(
      [
        { op: "trim", start: 4, end: 16 },
        { op: "cut", ranges: [{ start: 1, end: 3 }, { start: 6, end: 7 }] },
        { op: "trim", start: 1 },
        { op: "redact", secrets: true },
      ],
      [{ ...token, start: 8, end: 10 }],
    );
    expect(scan.opts?.range).toEqual({ start: 4, duration: 12 });
    // 8-10 s, less the 3 s cut before it, less the later trim's 1 s.
    expect(regions).toEqual([{ ...token, start: 4, end: 6 }]);
  });

  it("without a cut, a trim still scans its own window and keeps the hit times", async () => {
    const regions = await secretRegions([{ op: "trim", start: 4, end: 16 }, { op: "redact", secrets: true }], [{ ...token, start: 8, end: 10 }]);
    expect(scan.opts?.range).toEqual({ start: 4, duration: 12 });
    expect(regions).toEqual([{ ...token, start: 8, end: 10 }]);
  });

  it("tracks a region on the source's clock and brings its path back onto the post-cut clock", async () => {
    scan.path = [
      { t: 10, x: 10, y: 20 },
      { t: 11, x: 12, y: 20 },
      { t: 12, x: 14, y: 20 },
    ];
    const steps = await resolveSecrets(
      request([{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", regions: [{ ...token, start: 7, end: 9, track: "motion" }] }]),
      false,
    );
    expect(scan.tracked).toMatchObject([{ start: 10, end: 12 }]);
    const redact = steps[1];
    expect(redact?.op === "redact" && redact.regions[0]?.path).toEqual([
      { t: 7, x: 10, y: 20 },
      { t: 8, x: 12, y: 20 },
      { t: 9, x: 14, y: 20 },
    ]);
  });

  it("keeps one tracked point at a cut's join", async () => {
    scan.path = [
      { t: 1, x: 1, y: 0 },
      { t: 3, x: 3, y: 0 },
      { t: 4, x: 4, y: 0 },
      { t: 5, x: 5, y: 0 },
      { t: 6, x: 6, y: 0 },
    ];
    const steps = await resolveSecrets(
      request([{ op: "cut", ranges: [{ start: 2, end: 5 }] }, { op: "redact", regions: [{ ...token, track: "motion" }] }]),
      false,
    );
    const redact = steps[1];
    expect(redact?.op === "redact" && redact.regions[0]?.path).toEqual([
      { t: 1, x: 1, y: 0 },
      { t: 2, x: 5, y: 0 },
      { t: 3, x: 6, y: 0 },
    ]);
  });

  it("clockOps follows each step's own clock; unmapTime undoes it", () => {
    const ops = clockOps([{ op: "trim", start: 4, end: 16 }, { op: "scale", width: 160 }, { op: "cut", ranges: [{ start: 1, end: 3 }, { start: 2, end: 4 }, { start: 50, end: 60 }] }], 20);
    expect(ops).toEqual([
      { op: "trim", start: 4, end: 16 },
      { op: "cut", spans: [{ start: 1, end: 4 }] },
    ]);
    expect(unmapTime(0.5, ops)).toBe(4.5);
    expect(unmapTime(2, ops)).toBe(9);
    expect(clockOps([{ op: "trim", start: 2, duration: 5 }], null)).toEqual([{ op: "trim", start: 2, end: 7 }]);
    expect(unmapTime(6, [{ op: "cut", spans: [{ start: 2, end: 5 }, { start: 8, end: 9 }] }])).toBe(10);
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

  it("zoom highlightClicks needs the event log too, with or without follow (#499)", () => {
    expect(() => checkSteps([{ op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 100, height: 100 }], highlightClicks: true }], input)).toThrow("step 1: no event log at");
  });

  it("returns no clicks when no step follows them", () => {
    expect(checkSteps([{ op: "scale", width: 100 }, { op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 100, height: 100 }] }], input)).toEqual({});
  });
});

describe("prepareAssets", () => {
  it("gives a title_card step the bold weight unless bold is false (#499)", async () => {
    const req = { warnings: [] } as unknown as PipelineRequest;
    const a = await prepareAssets([{ op: "title_card", text: "Hi" }, { op: "title_card", text: "Hi", bold: true }, { op: "title_card", text: "Hi", bold: false }], req, dir, true);
    expect([a.titles[0]?.fontFile, a.titles[1]?.fontFile, a.titles[2]?.fontFile]).toEqual([bundledFontPath("bold"), bundledFontPath("bold"), bundledFontPath("regular")]);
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

  it("writes a same-stem output's markers to its own file, not over the input's (#394)", () => {
    const req = { ...request([{ op: "trim", start: 1, end: 5 }]), output: join(dir, "in.mkv"), srtPath: join(dir, "in.srt") };
    // The input's markers under the earlier stem-keyed name, and the current one.
    const own = [join(dir, "in.markers.json"), join(dir, "in.mp4.markers.json")];
    for (const p of own) writeFileSync(p, "original");
    const res = writeSidecars(req, plan({}), undefined, [{ t: 1, label: "x", at: "2026-01-01T00:00:00Z" }]);
    expect(res.markersPath).toBe(join(dir, "in.mkv.markers.json"));
    expect(JSON.parse(readFileSync(res.markersPath!, "utf8")).markers).toHaveLength(1);
    for (const p of own) expect(readFileSync(p, "utf8")).toBe("original");
    expect(req.warnings).toEqual([]);
  });

  it("still leaves the input's transcript alone when the output shares its base name (#394)", () => {
    const req = { ...request([{ op: "trim", start: 1, end: 5 }]), output: join(dir, "in.mkv"), srtPath: join(dir, "in.srt") };
    writeFileSync(req.srtPath, "original");
    const res = writeSidecars(req, plan({}), { cues: [{ start: 1, end: 2, text: "hi" }], opsBefore: 0 }, []);
    expect(res.subtitlesPath).toBeUndefined();
    expect(readFileSync(req.srtPath, "utf8")).toBe("original");
    expect(req.warnings.join(" ")).toMatch(/Subtitles were not written.*base name/);
  });
});
