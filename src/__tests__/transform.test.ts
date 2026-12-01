/** #419: transform (rotate, flip, straighten) and enhance as pipeline steps. */
import { describe, it, expect } from "vitest";
import { enhanceParts, straightenScale, transformParts } from "../utils/transform.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";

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
