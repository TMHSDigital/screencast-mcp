/** #423: animated text items and richer title cards. */
import { describe, it, expect } from "vitest";
import { assColorA, assHex, assText, buildTextAss, titleAss } from "../utils/textScene.js";
import { titleCardParts } from "../utils/produce.js";
import { planPipeline } from "../utils/pipeline.js";

const events = (ass: string) => ass.split("\n").filter((l) => l.startsWith("Dialogue:"));

describe("text helpers", () => {
  it("converts colors with opacity to ASS order and transparency", () => {
    expect(assColorA("#FF8800")).toBe("&H000088FF");
    expect(assColorA("#00000099")).toBe("&H66000000");
    expect(() => assColorA("red")).toThrow(/#rrggbb/);
  });
  it("escapes override braces and keeps line breaks", () => {
    expect(assText("a{b}\\c\nd")).toBe("abc\\Nd");
  });
});

describe("buildTextAss", () => {
  it("draws a lower third with a box, sliding in from the left, with a subtitle", () => {
    const ass = buildTextAss([{ text: "Ada Lovelace", subtitle: "Engineer", preset: "lower_third", from: 1, to: 5 }], 1920, 1080, 10);
    const [ev] = events(ass);
    expect(ev).toMatch(/^Dialogue: 0,0:00:01.00,0:00:05.00,Box,,0,0,0,,\{\\an1\\fs54\\b1/);
    expect(ev).toContain("\\move(-384,950,96,950,0,400)");
    expect(ev).toContain("Ada Lovelace\\N{\\fs33\\b0}Engineer");
    expect(ass).toContain("PlayResY: 1080");
  });
  it("places plain text at x, y and pops a badge", () => {
    const [plain] = events(buildTextAss([{ text: "Hi", x: 10, y: 20, color: "#00FF00" }], 640, 360, 4));
    expect(plain).toContain(",Plain,");
    expect(plain).toContain("\\1c&H0000FF00\\pos(10,20)");
    const [badge] = events(buildTextAss([{ text: "NEW", preset: "badge" }], 640, 360, 4));
    expect(badge).toContain("\\fscx60\\fscy60\\t(0,220,\\fscx100\\fscy100)");
    expect(badge).toContain("\\an9");
  });
  it("reveals typewriter text one character per event, the rest invisible", () => {
    const ev = events(buildTextAss([{ text: "abc", preset: "big_center", animation: "typewriter", from: 0, to: 5 }], 640, 360, 5));
    expect(ev).toHaveLength(3);
    expect(ev[0]).toMatch(/a\{\\alpha&HFF&\}bc$/);
    expect(ev[2]).toMatch(/,0:00:05.00,.*abc$/);
  });
  it("reveals word by word", () => {
    expect(events(buildTextAss([{ text: "one two three", animation: "word_by_word" }], 640, 360, 6))).toHaveLength(3);
  });
  it("checks item times and counts", () => {
    expect(() => buildTextAss([{ text: "x", from: 3, to: 2 }], 640, 360, 6)).toThrow(/to must be after from/);
    expect(() => buildTextAss([], 640, 360, 6)).toThrow(/at least one/);
  });
  it("draws a title card as a centred, fading pair of lines", () => {
    const ass = titleAss({ text: "Release 2.0", subtitle: "What's new", fontSize: 96 }, 1920, 1080, 3);
    expect(events(ass)[0]).toContain("\\an5\\fs96\\b1\\pos(960,540)");
    expect(events(ass)[0]).toContain("\\fad(200,400)");
  });
  it("keeps a named, 0x or @alpha fontColor on a card with a subtitle (#487)", () => {
    const card = (fontColor: string) => events(titleAss({ text: "Demo", subtitle: "v2", fontColor, fontSize: 48 }, 640, 360, 3))[0];
    expect(card("red")).toContain("\\1c&H000000FF");
    expect(card("0xFFD400")).toContain("\\1c&H0000D4FF");
    expect(card("#00FF00")).toContain("\\1c&H0000FF00");
    // white@0.8: 80% opaque, so 20% transparent (0x33).
    expect(card("white@0.8")).toContain("\\1c&H33FFFFFF");
    expect(assHex("Yellow")).toBe("#FFFF00");
    expect(() => assHex("chartreuse")).toThrow(/cannot be drawn with a subtitle or animation/);
    expect(() => assHex("white@2")).toThrow(/alpha/);
  });
});

describe("title card backgrounds", () => {
  const base = { width: 640, height: 360, fps: 30, fontSize: 48 };
  it("uses a gradient source for bgTo, and an image source for bgImage", () => {
    expect(titleCardParts("t.txt", "f.ttf", { ...base, bg: "#112233", bgTo: "#445566" }).color).toBe(
      "gradients=s=640x360:c0=#112233:c1=#445566:x0=0:y0=0:x1=0:y1=360:nb_colors=2:speed=0:d=3:r=30",
    );
    expect(titleCardParts("t.txt", "f.ttf", { ...base, bgImage: "C:/bg.png" }).color).toMatch(/^movie=filename=C\\\\:\/bg.png,scale=640:360:force_original_aspect_ratio=increase,crop=640:360/);
  });
  it("switches to the .ass path for a subtitle or animation", () => {
    const c = titleCardParts("t.txt", "f.ttf", { ...base, text: "Hi", subtitle: "there", assFile: "card.ass", fontsDir: "fonts" });
    expect(c.draw).toBe("subtitles=filename=card.ass:fontsdir=fonts");
    expect(c.ass).toContain("Hi\\N");
    expect(titleCardParts("t.txt", "f.ttf", base).ass).toBeUndefined();
  });
});

describe("pipeline text step", () => {
  it("writes the .ass at the step's frame and burns it", () => {
    const p = planPipeline("in.mp4", "out.mp4", [{ op: "scale", width: 640 }, { op: "text", items: [{ text: "Step 1", preset: "caption_bar" }] }],
      { width: 1280, height: 720, fps: 30, durationSec: 8, hasAudio: false }, {}, "standard", { texts: { 1: "t.ass" }, fontsDir: "fonts" });
    expect(p.files[0]!.path).toBe("t.ass");
    expect(p.files[0]!.content).toContain("PlayResX: 640");
    expect(p.files[0]!.content).toContain("0:00:08.00");
    expect(p.summary).toEqual(["scale to 640x360", "text 1 item(s)"]);
  });
});

describe("text step fontFile (#439)", () => {
  it("names the font's family in both styles", () => {
    const ass = buildTextAss([{ text: "hi" }], 640, 360, 4, "Bahnschrift");
    expect(ass).toMatch(/^Style: Box,Bahnschrift,/m);
    expect(ass).toMatch(/^Style: Plain,Bahnschrift,/m);
    expect(buildTextAss([{ text: "hi" }], 640, 360, 4)).toMatch(/^Style: Box,Inter,/m);
  });
  it("points the subtitles filter at the step's own fonts folder", () => {
    const p = planPipeline("in.mp4", "out.mp4", [{ op: "text", items: [{ text: "hi" }], fontFile: "x.ttf" }], { width: 640, height: 360, fps: 30, durationSec: 4, hasAudio: false }, undefined, undefined, {
      texts: { 0: "t.ass" },
      textFonts: { 0: { family: "Brand", dir: "C:/work/s0_fonts" } },
      fontsDir: "C:/bundled",
    });
    const g = p.args[p.args.indexOf("-filter_complex") + 1] ?? "";
    expect(g).toContain("s0_fonts");
    expect(g).not.toContain("bundled");
    expect(p.files[0]?.content).toContain("Style: Box,Brand,");
  });
});
