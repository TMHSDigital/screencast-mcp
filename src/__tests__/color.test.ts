/** #418: color correction as a pipeline step. */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLut, colorParts } from "../utils/color.js";
import { planPipeline } from "../utils/pipeline.js";

describe("colorParts", () => {
  it("builds eq, temperature, vignette in order and skips neutral values", () => {
    const c = colorParts({ exposure: 0.2, contrast: 1.1, saturation: 1, temperature: 6500, vignette: 0.5 }, "p0");
    expect(c.video).toBe("eq=brightness=0.1:contrast=1.1,vignette=a=0.575");
  });
  it("fills in from a preset, with explicit values winning", () => {
    expect(colorParts({ preset: "bw" }, "p0").video).toBe("eq=contrast=1.1:saturation=0");
    expect(colorParts({ preset: "warm", temperature: 4000 }, "p0").video).toContain("colortemperature=temperature=4000");
  });
  it("applies a LUT fully, or blended at a strength", () => {
    expect(colorParts({ lut: "C:\\luts\\film.cube" }, "p0").video).toBe("lut3d=file=C\\\\:/luts/film.cube");
    const half = colorParts({ lut: "a.cube", lutStrength: 0.5 }, "p2").video;
    expect(half).toContain("split[p2l0][p2l1];[p2l1]lut3d=file=a.cube[p2l2];[p2l0][p2l2]blend=all_mode=normal:all_opacity=0.5");
  });
  it("limits the correction to a window by laying a corrected copy over it", () => {
    const c = colorParts({ auto: "levels", start: 2, end: 5 }, "p1");
    expect(c.video).toBe("split[p1o][p1c];[p1c]normalize=smoothing=24:independence=0[p1cc];[p1o][p1cc]overlay=enable='between(t,2,5)':format=auto");
    expect(c.summary).toBe("color auto levels from 2s to 5s");
  });
  it("refuses a step that changes nothing", () => {
    expect(() => colorParts({ contrast: 1 }, "p0")).toThrow(/changes nothing/);
    // A LUT at strength 0 is no change, not an empty filter in the graph (#487).
    expect(() => colorParts({ lut: "a.cube", lutStrength: 0 }, "p0")).toThrow(/changes nothing/);
    const kept = colorParts({ lut: "a.cube", lutStrength: 0, contrast: 1.2 }, "p0");
    expect(kept.video).toBe("eq=contrast=1.2");
    expect(kept.summary).not.toMatch(/LUT/);
  });
  it("is a pipeline step that keeps the frame size", () => {
    const p = planPipeline("in.mp4", "out.mp4", [{ op: "color", preset: "vivid" }], { width: 640, height: 360, fps: 30, durationSec: 5, hasAudio: false });
    expect(p.summary).toEqual(["color vivid: contrast 1.08, saturation 1.35"]);
    expect([p.width, p.height]).toEqual([640, 360]);
  });
});

describe("checkLut", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-lut-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("accepts a .cube with LUT_3D_SIZE and refuses others", () => {
    const good = join(dir, "ok.cube");
    writeFileSync(good, "TITLE \"x\"\nLUT_3D_SIZE 2\n0 0 0\n");
    expect(checkLut(good)).toBe(good);
    const bad = join(dir, "bad.cube");
    writeFileSync(bad, "LUT_1D_SIZE 4\n");
    expect(() => checkLut(bad)).toThrow(/not a 3D .cube/);
    expect(() => checkLut(join(dir, "none.cube"))).toThrow(/not found/);
    const png = join(dir, "x.png");
    writeFileSync(png, "x");
    expect(() => checkLut(png)).toThrow(/.cube or .3dl/);
  });
});
