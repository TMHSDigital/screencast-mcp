/** #419: transform (rotate, flip, straighten) and enhance as pipeline steps. */
import { describe, it, expect } from "vitest";
import { enhanceParts, straightenScale, transformParts, trfOption, vidstabFilters } from "../utils/transform.js";
import { placeTrf, planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { pickStabilizers } from "../utils/pipelineExec.js";
import { KEY_FILTERS, stabilizerFor } from "../utils/capabilities.js";

const SRC = { width: 640, height: 360, fps: 30, durationSec: 5, hasAudio: false };
const plan = (steps: PipelineStep[]) => planPipeline("in.mp4", "out.mp4", steps, SRC);

describe("transformParts", () => {
  it("rotates by quarter turns, swapping width and height", () => {
    expect(transformParts({ rotate: 90 }, 640, 360)).toMatchObject({ video: "transpose=clock", width: 360, height: 640 });
    expect(transformParts({ rotate: 270 }, 640, 360).video).toBe("transpose=cclock");
    expect(transformParts({ rotate: 180, flipH: true }, 640, 360)).toMatchObject({ video: "hflip,vflip,hflip", width: 640, height: 360 });
  });
  it("straightens by growing just enough to hide the corners", () => {
    expect(straightenScale(640, 360, 0)).toBe(1);
    const s = straightenScale(640, 360, 5);
    expect(s).toBeCloseTo(Math.cos(Math.PI / 36) + (640 / 360) * Math.sin(Math.PI / 36), 6);
    const t = transformParts({ straighten: -5 }, 640, 360);
    expect(t.video).toMatch(/^scale=\d+:\d+,rotate=a=-0.0873:ow=640:oh=360:c=black$/);
  });
  it("refuses an empty transform", () => {
    expect(() => transformParts({}, 640, 360)).toThrow(/changes nothing/);
  });
});

describe("enhanceParts", () => {
  it("orders deinterlace, stabilize, denoise, sharpen", () => {
    const e = enhanceParts({ sharpen: 0.5, denoise: "light", stabilize: true, deinterlace: true });
    expect(e.video).toBe("bwdif=mode=send_frame,deshake=rx=32:ry=32:edge=clamp,hqdn3d=2:1.5:3:2.5,unsharp=5:5:0.75:5:5:0");
    expect(() => enhanceParts({ sharpen: 0 })).toThrow(/changes nothing/);
  });
});

describe("two-pass vidstab stabilizing (#432)", () => {
  const WIN_TRF = "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\screencast-pipeline-x\\s0_stabilize.trf";

  it("escapes a Windows .trf path for the filter graph", () => {
    expect(trfOption(WIN_TRF)).toBe("C\\\\:/Users/O\\\\\\'Brien/AppData/Local/Temp/screencast-pipeline-x/s0_stabilize.trf");
    expect(trfOption("/tmp/a,b[1];c.trf")).toBe("/tmp/a\\,b\\[1\\]\\;c.trf");
  });
  it("builds the detect and transform filters around the same file", () => {
    const e = enhanceParts({ stabilize: true, method: "vidstab", deinterlace: true, sharpen: 0.5 }, { trf: "T.trf", fps: 60 });
    expect(e.detect).toBe("bwdif=mode=send_frame,vidstabdetect=result=T.trf:shakiness=5:accuracy=15");
    expect(e.video).toBe("bwdif=mode=send_frame,vidstabtransform=input=T.trf:smoothing=30:zoom=0:optzoom=1,unsharp=5:5:0.75:5:5:0");
    expect(e.stabilize).toBe("vidstab");
    expect(e.summary).toContain("stabilize (vidstab, two-pass)");
    expect(vidstabFilters("T.trf", 30).transform).toContain("smoothing=15");
  });
  it("keeps deshake when asked, or when no method was chosen", () => {
    for (const method of ["deshake", undefined] as const) {
      const e = enhanceParts({ stabilize: true, ...(method && { method }) });
      expect(e.video).toBe("deshake=rx=32:ry=32:edge=clamp");
      expect(e.detect).toBeUndefined();
      expect(e.stabilize).toBe("deshake");
    }
    expect(() => enhanceParts({ method: "vidstab", sharpen: 0.5 })).toThrow(/stabilize: true/);
  });
  it("plans a detect pass over the input and graph up to the step", () => {
    const p = plan([{ op: "trim", start: 1, end: 4 }, { op: "crop", x: 0, y: 0, width: 320, height: 240 }, { op: "enhance", stabilize: true, method: "vidstab" }, { op: "scale", width: 160 }]);
    expect(p.stabilize).toHaveLength(1);
    const pass = p.stabilize[0]!;
    expect(pass).toMatchObject({ step: 2, method: "vidstab", trf: "<stabilize 3.trf>" });
    expect(pass.args).toEqual([
      "-y", "-ss", "1", "-t", "3", "-i", "in.mp4",
      "-filter_complex", "[0:v]crop=320:240:0:0[p1];[p1]vidstabdetect=result=<stabilize 3.trf>:shakiness=5:accuracy=15[p2d]",
      "-map", "[p2d]", "-an", "-f", "null", "-",
    ]);
    const graph = p.args[p.args.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[p1]vidstabtransform=input=<stabilize 3.trf>:smoothing=15:zoom=0:optzoom=1[p2]");
    expect(p.summary[2]).toBe("enhance stabilize (vidstab, two-pass)");
  });
  it("puts the real, escaped path into both commands", () => {
    const p = placeTrf(plan([{ op: "enhance", stabilize: true, method: "vidstab" }]), () => WIN_TRF);
    const escaped = trfOption(WIN_TRF);
    expect(p.stabilize[0]!.trf).toBe(escaped);
    expect(p.stabilize[0]!.args!.join(" ")).toContain(`vidstabdetect=result=${escaped}:`);
    expect(p.args.join(" ")).toContain(`vidstabtransform=input=${escaped}:`);
    expect([...p.args, ...p.stabilize[0]!.args!].join(" ")).not.toContain("<stabilize");
    // A path given up front needs no second step.
    const given = planPipeline("in.mp4", "out.mp4", [{ op: "enhance", stabilize: true, method: "vidstab" }], SRC, {}, "standard", { trf: { 0: WIN_TRF } });
    expect(given.args).toEqual(p.args);
  });
  it("names deshake in the plan and needs no extra pass", () => {
    const p = plan([{ op: "enhance", stabilize: true }]);
    expect(p.stabilize).toEqual([{ step: 0, method: "deshake" }]);
    expect(placeTrf(p, () => WIN_TRF)).toBe(p);
    expect(plan([{ op: "enhance", sharpen: 0.3 }]).stabilize).toEqual([]);
  });
  it("picks vidstab when the build has both filters, deshake otherwise", () => {
    const steps: PipelineStep[] = [{ op: "enhance", stabilize: true }, { op: "enhance", stabilize: true, method: "deshake" }, { op: "enhance", sharpen: 0.2 }];
    expect(pickStabilizers(steps, () => true).map((s) => (s.op === "enhance" ? s.method : null))).toEqual(["vidstab", "deshake", undefined]);
    expect(pickStabilizers(steps, (f) => f !== "vidstabtransform").map((s) => (s.op === "enhance" ? s.method : null))).toEqual(["deshake", "deshake", undefined]);
    expect(() => pickStabilizers([{ op: "enhance", stabilize: true, method: "vidstab" }], () => false)).toThrow(/no vidstab filters/);
  });
  it("tells doctor which stabilizer is the default", () => {
    expect(stabilizerFor({ vidstabdetect: true, vidstabtransform: true })).toBe("vidstab");
    expect(stabilizerFor({ vidstabdetect: true, vidstabtransform: false })).toBe("deshake");
    expect(KEY_FILTERS.filter((f) => f.filter.startsWith("vidstab")).every((f) => f.fallback === "deshake")).toBe(true);
  });
});

describe("pipeline transform and enhance", () => {
  it("tracks the turned frame and stops later click-based steps", () => {
    const p = plan([{ op: "transform", rotate: 90 }, { op: "scale", width: 180 }]);
    expect([p.width, p.height]).toEqual([180, 320]);
    expect(p.geometry).toBeNull();
  });
  it("refuses a fixed redact after a stabilize, which moves the picture", () => {
    expect(() => plan([{ op: "enhance", stabilize: true }, { op: "redact", regions: [{ x: 0, y: 0, width: 10, height: 10 }] }])).toThrow(
      /redact comes after stabilize/,
    );
  });
});
