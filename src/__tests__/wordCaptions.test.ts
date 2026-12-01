/** #424: word-by-word captions as a generated .ass script. */
import { describe, it, expect } from "vitest";
import { assColor, buildWordAss, cuesToWords, groupWords } from "../utils/wordCaptions.js";
import { planPipeline } from "../utils/pipeline.js";
import { recipeSteps } from "../utils/recipes.js";

const WORDS = [
  { start: 0.5, end: 0.8, text: "Click" },
  { start: 0.8, end: 1.0, text: "the" },
  { start: 1.0, end: 1.4, text: "button." },
  { start: 1.5, end: 1.8, text: "Then" },
  { start: 3.0, end: 3.4, text: "wait" },
];
const events = (ass: string) => ass.split("\n").filter((l) => l.startsWith("Dialogue:"));

describe("word timing", () => {
  it("keeps word-level cues and splits line cues by length", () => {
    expect(cuesToWords(WORDS)).toHaveLength(5);
    const split = cuesToWords([{ start: 0, end: 2, text: "a bbb" }]);
    expect(split.map((w) => w.text)).toEqual(["a", "bbb"]);
    expect(split[0]!.end).toBeCloseTo(0.6667, 3);
    expect(split[1]!.end).toBe(2);
  });
  it("groups at most maxWords, breaking at sentence ends and pauses", () => {
    expect(groupWords(WORDS, 3).map((g) => g.map((w) => w.text).join(" "))).toEqual(["Click the button.", "Then", "wait"]);
    expect(groupWords(WORDS, 2).map((g) => g.length)).toEqual([2, 1, 1, 1]);
  });
  it("turns #rrggbb into ASS colour order", () => {
    expect(assColor("#FFD400")).toBe("&H0000D4FF");
    expect(() => assColor("yellow")).toThrow(/#rrggbb/);
  });
});

describe("buildWordAss", () => {
  it("writes karaoke as one event per group with per-word \\k timing", () => {
    const { ass, lines } = buildWordAss(WORDS, 1920, 1080, "karaoke");
    expect(ass).toContain("PlayResX: 1920");
    const ev = events(ass);
    expect(ev[0]).toBe("Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,{\\k30}Click {\\k20}the {\\k40}button.");
    expect(lines.map((l) => l.text)).toEqual(["Click the button.", "Then", "wait"]);
  });
  it("highlights the current word in its own event for pop and box", () => {
    const ev = events(buildWordAss(WORDS, 1280, 720, "pop", { highlightColor: "#00FF00", uppercase: true }).ass);
    expect(ev[1]).toContain("CLICK {\\c&H0000FF00\\fscx118");
    expect(ev[1]).toContain("}THE{\\r} BUTTON.");
    expect(events(buildWordAss(WORDS, 1280, 720, "box").ass)[0]).toContain("\\3c&H0000D4FF\\bord10}Click{\\r}");
  });
  it("shows one word at a time for word, and places the line", () => {
    const { ass } = buildWordAss(WORDS, 1280, 720, "word", { position: "middle" });
    expect(events(ass)).toHaveLength(5);
    expect(ass).toMatch(/Style: Default,Inter,61,.*,5,77,77,65,1/);
  });
  it("strips override braces from spoken text", () => {
    expect(buildWordAss([{ start: 0, end: 1, text: "a{\\b1}b" }], 640, 360, "karaoke").ass).toContain("}ab");
  });
});

describe("word styles in the pipeline and recipes", () => {
  it("writes the .ass for the step's frame and burns it without force_style", () => {
    const p = planPipeline("in.mp4", "out.mp4", [{ op: "scale", width: 640 }, { op: "burn_subtitles", subtitles: "c.srt", style: "karaoke" }],
      { width: 1280, height: 720, fps: 30, durationSec: 5, hasAudio: true }, {}, "standard",
      { subtitles: { 1: "c.srt" }, words: { 1: { cues: WORDS, assPath: "w.ass" } }, fontsDir: "fonts" });
    expect(p.files[0]!.path).toBe("w.ass");
    expect(p.files[0]!.content).toContain("PlayResX: 640");
    const g = p.args[p.args.indexOf("-filter_complex") + 1];
    expect(g).toContain("subtitles=filename=w.ass:fontsdir=fonts");
    expect(g).not.toContain("force_style");
    expect(p.summary.at(-1)).toBe("burn_subtitles from a file, karaoke word-by-word");
  });
  it("social_reel uses pop captions", () => {
    const r = recipeSteps("social_reel", { hasAudio: true, hasClicks: false, transcribeBlocker: null });
    expect(r.steps.find((s) => s.op === "burn_subtitles")).toMatchObject({ style: "pop" });
  });
});
