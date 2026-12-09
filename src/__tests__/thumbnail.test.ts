/** #429: thumbnails. */
import { describe, it, expect } from "vitest";
import { buildThumbnailArgs, frameScore, jpegFallbackPath, thumbnailAss, thumbnailCandidates, SCORE_H, SCORE_W } from "../utils/thumbnail.js";

const n = SCORE_W * SCORE_H;
const flat = (v: number) => new Uint8Array(n).fill(v);
const checker = () => Uint8Array.from({ length: n }, (_, i) => ((i % SCORE_W) + Math.floor(i / SCORE_W)) % 2 ? 200 : 40);
const soft = () => Uint8Array.from({ length: n }, (_, i) => 60 + Math.round(((i % SCORE_W) / SCORE_W) * 120));

describe("frameScore", () => {
  it("scores black, white and flat frames zero", () => {
    expect(frameScore(flat(5))).toBe(0);
    expect(frameScore(flat(250))).toBe(0);
    expect(frameScore(flat(128))).toBe(0);
  });
  it("prefers sharp detail to a soft gradient", () => {
    expect(frameScore(checker())).toBeGreaterThan(frameScore(soft()));
    expect(frameScore(soft())).toBeGreaterThan(0);
  });
});

describe("thumbnail builders", () => {
  it("spreads candidates over the middle of the video", () => {
    const c = thumbnailCandidates(100, 4);
    expect(c[0]).toBeGreaterThan(5);
    expect(c.at(-1)).toBeLessThan(95);
  });
  it("writes the title and subtitle in the chosen look", () => {
    expect(thumbnailAss({}, 1280, 720)).toBeNull();
    const bold = thumbnailAss({ title: "Ship it", subtitle: "in 5 minutes" }, 1280, 720)!;
    expect(bold).toContain("{\\an1\\pos(64,662)}{\\fs94}Ship it\\N{\\fs42\\b0}in 5 minutes");
    expect(thumbnailAss({ title: "x", style: "split" }, 1280, 720)).toContain("\\an4\\pos(64,360)\\q0");
  });
  it("crops to the focus, fills the size, and darkens for clean and split", () => {
    const a = buildThumbnailArgs("in.mp4", 3, "t.png", { focus: { x: 100, y: 50, width: 640, height: 360 }, style: "clean", title: "x" }, { width: 1920, height: 1080 }, "t.ass", "fonts");
    const vf = a[a.indexOf("-vf") + 1]!;
    expect(vf).toMatch(/^crop=640:360:100:50,scale=1280:720:force_original_aspect_ratio=increase:flags=lanczos,crop=1280:720,setsar=1,drawbox=x=0:y=ih\*0.6/);
    expect(vf).toContain("subtitles=filename=t.ass:fontsdir=fonts");
    expect(buildThumbnailArgs("in.mp4", 3, "t.jpg", { size: "square" }, { width: 1920, height: 1080 }, null, "f")).toContain("-q:v");
    expect(() => buildThumbnailArgs("in.mp4", 3, "t.png", { focus: { x: 1800, y: 0, width: 400, height: 100 } }, { width: 1920, height: 1080 }, null, "f")).toThrow(/outside/);
  });
  it("keeps a % in the file name literal, like every other still (#238, #501)", () => {
    const args = buildThumbnailArgs("in.mp4", 3, "50%done.png", {}, { width: 1920, height: 1080 }, null, "f");
    expect(args.slice(-3)).toEqual(["-update", "1", "50%done.png"]);
    expect(buildThumbnailArgs("in.mp4", 3, "t.jpg", {}, { width: 1920, height: 1080 }, null, "f").slice(-5)).toEqual(["-q:v", "3", "-update", "1", "t.jpg"]);
  });
});

describe("jpegFallbackPath (#448)", () => {
  it("replaces any extension, and has no fallback for a JPEG", () => {
    expect(jpegFallbackPath("C:/out/thumb.png")).toBe("C:/out/thumb.jpg");
    expect(jpegFallbackPath("thumb.BMP")).toBe("thumb.jpg");
    expect(jpegFallbackPath("a.b/thumb.webp")).toBe("a.b/thumb.jpg");
    expect(jpegFallbackPath("a.b/thumb")).toBe("a.b/thumb.jpg");
    expect(jpegFallbackPath("thumb.jpg")).toBeNull();
    expect(jpegFallbackPath("thumb.JPEG")).toBeNull();
  });
});
