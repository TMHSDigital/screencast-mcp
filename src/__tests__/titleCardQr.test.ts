/** #434: a QR code on title cards, in the tool's command and the pipeline step. */
import { describe, it, expect } from "vitest";
import { buildTitleCard, titleCardParts } from "../utils/produce.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";
import { pipelineStepSchema } from "../utils/pipelineStep.js";
import { argAfter, defined } from "./testUtils.js";

const URL = "https://example.com/demo";
const base = { width: 1920, height: 1080, fps: 30, fontSize: 96 };

describe("title card with a QR code", () => {
  it("overlays the PNG on the finished card, held for its length", () => {
    const c = titleCardParts("t.txt", "f.ttf", { ...base, qr: { text: URL }, qrFile: "C:\\Temp\\qr.png" });
    expect(c.draw).toMatch(/^drawtext=.*\[cardt\];movie=filename=C\\\\:\/Temp\/qr\.png\[cardq\];\[cardt\]\[cardq\]overlay=1558:718$/);
    const qr = defined(c.qr);
    expect(qr).toMatchObject({ file: "C:\\Temp\\qr.png", side: 297, x: 1558, y: 718, version: 2, modules: 25, modulePx: 9, plate: true });
    expect(qr.png.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(titleCardParts("t.txt", "f.ttf", base).qr).toBeUndefined();
    expect(titleCardParts("t.txt", "f.ttf", base).draw).not.toContain("overlay");
  });
  it("draws on the card itself only when the background is light throughout", () => {
    const plate = (o: object) => defined(titleCardParts("t.txt", "f.ttf", { ...base, qr: { text: URL }, ...o }).qr).plate;
    expect(plate({})).toBe(true); // black by default
    expect(plate({ bg: "#101020" })).toBe(true);
    expect(plate({ bg: "white" })).toBe(false);
    expect(plate({ bg: "#ffffff", bgTo: "#ffe08a" })).toBe(false);
    expect(plate({ bg: "#ffffff", bgTo: "#102040" })).toBe(true);
    expect(plate({ bg: "white", bgImage: "photo.jpg" })).toBe(true);
  });
  it("keeps the subtitle and animation path, and honours size and position", () => {
    const c = titleCardParts("t.txt", "f.ttf", { ...base, text: "Thanks", subtitle: "Scan for the docs", assFile: "card.ass", fontsDir: "fonts", qr: { text: URL, size: 400, position: "bottom-left" }, tag: "p3" });
    expect(c.draw).toBe("subtitles=filename=card.ass:fontsdir=fonts[p3t];movie=filename=<qr.png>[p3q];[p3t][p3q]overlay=65:619");
    expect(c.ass).toContain("Thanks");
  });
  it("is one filter graph for the tool's -vf", () => {
    const card = buildTitleCard("t.txt", "f.ttf", "o.mp4", { qr: { text: URL }, qrFile: "qr.png" });
    expect(argAfter(card.args, "-vf")).toContain("[cardt];movie=filename=qr.png[cardq];[cardt][cardq]overlay=");
    expect(defined(card.qr).file).toBe("qr.png");
  });
  it("fails before any ffmpeg run when the code cannot be scanned at that size", () => {
    expect(() => titleCardParts("t.txt", "f.ttf", { ...base, qr: { text: URL, size: 50 } })).toThrow(/too small to scan/);
  });
});

describe("pipeline title_card step with a QR code", () => {
  const SRC = { width: 1280, height: 720, fps: 30, durationSec: 10, hasAudio: true };
  const outro: PipelineStep = { op: "title_card", text: "Thanks", at: "outro", duration: 3, bg: "#101020", bgTo: "#2040a0", qr: { text: URL } };
  const plan = (titles: Record<number, { textFile: string; fontFile: string; qrFile?: string }>) =>
    planPipeline("in.mp4", "out.mp4", [{ op: "scale", width: 640 }, outro], SRC, {}, "standard", { titles });

  it("accepts qr in the step schema", () => {
    expect(pipelineStepSchema.safeParse(outro).success).toBe(true);
    expect(pipelineStepSchema.safeParse({ ...outro, qr: { size: 200 } }).success).toBe(false);
  });
  it("writes the PNG beside the card's text and overlays it inside the card's branch", () => {
    const p = plan({ 1: { textFile: "work/s1_title.txt", fontFile: "f.ttf" } });
    const file = defined(p.files.find((f) => f.path === "work/s1_title_qr.png"));
    expect(Buffer.from(file.content as Uint8Array).subarray(1, 4).toString("latin1")).toBe("PNG");
    const g = argAfter(p.args, "-filter_complex");
    // 640x360: 3 px modules, 99 px a side, 22 px in from the corner.
    expect(g).toContain("[p1t];movie=filename=work/s1_title_qr.png[p1q];[p1t][p1q]overlay=519:239,setsar=1,format=yuv420p[p1c]");
    expect(p.summary.at(-1)).toBe("title_card outro, 3s, QR code 99 px on a white plate");
  });
  it("names a placeholder in a dry run, and takes a given path", () => {
    expect(plan({ 1: { textFile: "<title 1.txt>", fontFile: "f.ttf" } }).files.map((f) => f.path)).toEqual(["<title 1_qr.png>"]);
    expect(plan({ 1: { textFile: "t.txt", fontFile: "f.ttf", qrFile: "mine.png" } }).files.map((f) => f.path)).toEqual(["mine.png"]);
  });
});
