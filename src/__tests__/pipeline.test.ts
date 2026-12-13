/** #125: pipeline planning - fused graph, tracked frame, step rules. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE_OPS, planPipeline, type PipelineStep } from "../utils/pipeline.js";

const SRC = { width: 1280, height: 720, fps: 30, durationSec: 20, hasAudio: true };
const plan = (steps: PipelineStep[], src = SRC) => planPipeline("in.mp4", "out.mp4", steps, src);
const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1];
const audioCodec = (args: string[]) => args[args.indexOf("-c:a") + 1];

describe("planPipeline", () => {
  it("turns a leading trim into an input seek and chains the rest in one graph", () => {
    const p = plan([
      { op: "trim", start: 2, end: 8 },
      { op: "crop", x: 0, y: 0, width: 640, height: 360 },
      { op: "scale", width: 320 },
    ]);
    expect(p.args.slice(0, 7)).toEqual(["-y", "-ss", "2", "-t", "6", "-i", "in.mp4"]);
    expect(graphOf(p.args)).toBe("[0:v]crop=640:360:0:0[p1];[p1]scale=320:-2[p2]");
    expect(p.args).toContain("[p2]");
    expect([p.width, p.height, p.durationSec]).toEqual([320, 180, 6]);
    expect(audioCodec(p.args)).toBe("aac");
  });

  it("trims later in the chain with trim/atrim, on the timeline as it is at that step", () => {
    const p = plan([{ op: "speed", factor: 2 }, { op: "trim", start: 1, duration: 3 }]);
    const g = graphOf(p.args);
    expect(g).toContain("[0:v]setpts=PTS/2,fps=30[p0];[p0]trim=start=1:end=4,setpts=PTS-STARTPTS[p1]");
    expect(g).toContain("[0:a]atempo=2,atrim=start=1:end=4,asetpts=PTS-STARTPTS[aout]");
    expect(p.durationSec).toBe(3);
  });

  it("seeks for a later trim when every step before it only changes the picture's space (#476)", () => {
    const p = plan([
      { op: "crop", x: 0, y: 0, width: 640, height: 360 },
      { op: "transform", rotate: 180 },
      { op: "redact", regions: [{ x: 10, y: 10, width: 50, height: 20 }] },
      { op: "trim", start: 12, end: 14 },
    ]);
    expect(p.args.slice(0, 7)).toEqual(["-y", "-ss", "12", "-t", "2", "-i", "in.mp4"]);
    expect(graphOf(p.args)).not.toContain("trim=");
    expect(p.summary.at(-1)).toBe("trim 12-14s: input seek");
    expect(p.durationSec).toBe(2);
  });

  it("keeps a trim filter after a step with times or one that measures, and says why (#476)", () => {
    for (const [before, op] of [
      [{ op: "redact", regions: [{ x: 10, y: 10, width: 50, height: 20, start: 1, end: 3 }] }, "redact"],
      [{ op: "color", auto: "levels" }, "color"],
      [{ op: "fade", in: 1 }, "fade"],
    ] as Array<[PipelineStep, string]>) {
      const p = plan([before, { op: "trim", start: 12, end: 14 }]);
      expect(p.args.slice(0, 3), op).toEqual(["-y", "-i", "in.mp4"]);
      expect(graphOf(p.args)).toContain("trim=start=12:end=14");
      expect(p.summary.at(-1)).toBe(`trim 12-14s: trim filter (after ${op}, so the video is decoded from 0; trim first to seek)`);
    }
  });

  it("validates each step against the frame it receives", () => {
    expect(() => plan([{ op: "scale", width: 640 }, { op: "crop", x: 400, y: 0, width: 400, height: 300 }])).toThrow(/outside the 640x360 frame/);
    expect(() =>
      plan([{ op: "crop", x: 0, y: 0, width: 400, height: 300 }, { op: "redact", regions: [{ x: 350, y: 0, width: 100, height: 10 }] }]),
    ).toThrow(/outside the 400x300/);
    expect(() => plan([{ op: "trim", start: 30, end: 40 }])).toThrow(/20s long/);
  });

  it("allows export steps only last and sets the encoder from the preset", () => {
    expect(() => plan([{ op: "export_preset", platform: "youtube" }, { op: "scale", width: 640 }])).toThrow(/must be the last step/);
    const p = plan([{ op: "export_preset", platform: "tiktok" }]);
    expect([p.width, p.height, p.fps]).toEqual([1080, 1920, 30]);
    expect(p.args).toContain("-b:v");
    expect(p.args).not.toContain("-crf");
  });

  it("namespaces each step's labels so repeated ops do not collide", () => {
    const p = plan([
      { op: "redact", regions: [{ x: 0, y: 0, width: 10, height: 10 }], style: "blur" },
      { op: "redact", regions: [{ x: 20, y: 20, width: 10, height: 10 }], style: "pixelate" },
    ]);
    const g = graphOf(p.args);
    expect(g).toContain("[p0base]");
    expect(g).toContain("[p1base]");
    expect(p.args[p.args.indexOf("-map") + 1]).toBe("[p1out]");
  });

  it("copies audio untouched when no step changes timing, and handles silent sources", () => {
    const p = plan([{ op: "crop", x: 0, y: 0, width: 640, height: 360 }]);
    expect(p.args).toContain("0:a");
    expect(audioCodec(p.args)).toBe("copy");
    const silent = plan([{ op: "speed", factor: 2 }], { ...SRC, hasAudio: false });
    expect(silent.args).not.toContain("-c:a");
    expect(graphOf(silent.args)).not.toContain("[0:a]");
  });

  it("carries a preset's audio filter and namespaced layout into the graph", () => {
    const steam = plan([{ op: "trim", start: 0, end: 4 }, { op: "export_preset", platform: "steam_trailer" }]);
    expect(graphOf(steam.args)).toContain("[0:a]loudnorm=I=-14:TP=-1:LRA=11,aresample=48000[aout]");
    expect(steam.args).toContain("-x264-params");
    const reel = plan([{ op: "scale", width: 640 }, { op: "export_preset", platform: "vertical_reel" }]);
    const g = graphOf(reel.args);
    expect(g).toContain("[p0]split=2[p1bg][p1fg];");
    expect(g).toContain("[p1b][p1f]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,format=yuv420p[p1]");
    expect([reel.width, reel.height]).toEqual([1080, 1920]);
  });

  const x264 = (args: string[]) => [args[args.indexOf("-preset") + 1], args[args.indexOf("-crf") + 1]];
  it("an export_gif tail plans a fast near-lossless first stage (#498)", () => {
    const p = plan([{ op: "scale", width: 640 }, { op: "export_gif", format: "webp", maxBytes: 3_000_000 }]);
    expect(p.gif).toEqual({ format: "webp", maxBytes: 3_000_000 });
    expect(x264(p.args)).toEqual(["veryfast", "14"]);
  });
  it("a timeline part (intermediate) gets the same encode, even with a redaction (#498)", () => {
    const steps: PipelineStep[] = [{ op: "redact", regions: [{ x: 10, y: 10, width: 100, height: 20 }] }];
    expect(x264(planPipeline("in.mp4", "out.mp4", steps, SRC, undefined, "high", { intermediate: true }).args)).toEqual(["veryfast", "14"]);
    // A final output with a redaction keeps "high" (#204).
    expect(x264(plan(steps).args)).toEqual(["medium", "18"]);
  });
});

describe("pipeline redaction safety (#204)", () => {
  const zoom: PipelineStep = { op: "zoom", keyframes: [{ t: 1, x: 0, y: 0, width: 640, height: 360 }] };
  const redact: PipelineStep = { op: "redact", regions: [{ x: 10, y: 10, width: 100, height: 20 }] };
  it("refuses a redact after a zoom, which moves the content under the box", () => {
    expect(() => plan([zoom, redact])).toThrow(/redact comes after zoom/);
    expect(() => plan([redact, zoom])).not.toThrow();
  });
  it("encodes a redacting pipeline at high quality, like redact_region", () => {
    const high = plan([{ op: "scale", width: 640 }], SRC);
    const red = plan([redact]);
    const crf = (a: string[]) => a[a.indexOf("-crf") + 1];
    expect(crf(red.args)).not.toBe(crf(high.args));
    expect(crf(red.args)).toBe(crf(planPipeline("in.mp4", "out.mp4", [{ op: "scale", width: 640 }], SRC, {}, "high").args));
  });
});

describe("pipeline music step (#367)", () => {
  const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";
  const music = { op: "music", music: "bed.mp3" } as const;

  it("loops the music in as an extra input and mixes it under the audio", () => {
    const p = plan([{ op: "scale", width: 640 }, music]);
    expect(p.args.join(" ")).toContain("-stream_loop -1 -i bed.mp3");
    const g = graphOf(p.args);
    expect(g).toContain("[1:a]atrim=end=20,afade=t=in:st=0:d=1,afade=t=out:st=18:d=2,volume=0.25[mmusic]");
    expect(g).toContain("[0:a][mmusic]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]");
    expect(p.args.join(" ")).toContain("-map [aout]");
    expect(p.args.join(" ")).toContain("-c:a aac");
    expect(p.summary.at(-1)).toBe("music, mixed with the audio");
  });

  it("is the only audio of a silent video, cut to its length after a trim", () => {
    const p = plan([{ op: "trim", start: 2, end: 7 }, { ...music, musicVolume: 0.5 }], { ...SRC, hasAudio: false });
    expect(graphOf(p.args)).toContain("[1:a]atrim=end=5,afade=t=in:st=0:d=1,afade=t=out:st=3:d=2,volume=0.5[aout]");
    expect(p.args.join(" ")).toContain("-map [aout]");
    expect(p.args.join(" ")).toContain("-c:a aac");
  });

  it("ducks under audio that earlier steps filtered, splitting it for the sidechain", () => {
    const p = plan([{ op: "speed", factor: 2 }, { ...music, duck: true }]);
    const g = graphOf(p.args);
    expect(g).toMatch(/\[0:a\]atempo=2(\.0)?\[mbase\]/);
    expect(g).toContain("[mbase]asplit[mbase][mkey]");
    expect(g).toContain("[mmusic][mkey]sidechaincompress");
    expect(g).toContain("[mbase][mducked]amix");
    expect(g).toContain("atrim=end=10,");
  });

  it("an export after it filters the mix", () => {
    const g = graphOf(plan([music, { op: "export_preset", platform: "steam_trailer" }]).args);
    expect(g).toMatch(/\[0:a\]\[mmusic\]amix=[^;]*\[mmix\]/);
    expect(g).toMatch(/\[mmix\]loudnorm=[^;]*\[aout\]/);
  });

  it("must come last, before an export_preset only", () => {
    expect(() => plan([music, { op: "scale", width: 640 }])).toThrow("step 1: music goes last");
    expect(() => plan([music, { op: "export_gif" }])).toThrow("a GIF has no sound");
  });
});

describe("pipeline title_card step (#367)", () => {
  const titles = { 1: { textFile: "t1.txt", fontFile: "f.ttf" }, 2: { textFile: "t2.txt", fontFile: "f.ttf" } };
  const planT = (steps: PipelineStep[], src = SRC) => planPipeline("in.mp4", "out.mp4", steps, src, {}, "standard", { titles });
  const intro = { op: "title_card", text: "Hello", duration: 2 } as const;
  const outro = { op: "title_card", text: "Bye", at: "outro", duration: 3 } as const;

  it("puts an intro card in front, in the same graph, at the frame the edits left", () => {
    const p = planT([{ op: "scale", width: 640 }, intro]);
    const g = graphOf(p.args);
    expect(g).toContain("color=c=black:s=640x360:d=2:r=30,drawtext=");
    expect(g).toContain("fontsize=32:"); // 96 px at 1080p, scaled to 360p
    expect(g).toContain("[p1c][p1s][p1v][p1a]concat=n=2:v=1:a=1[p1][p1m]");
    expect(g).toContain("anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=2[p1s]");
    expect(p.args).toContain("[p1m]");
    expect(p.durationSec).toBe(22);
    expect(p.timeOps.at(-1)).toEqual({ op: "shift", sec: 2 });
    expect(p.summary.at(-1)).toBe("title_card intro, 2s");
  });

  it("closes the audio chain so far into the concat", () => {
    const g = graphOf(planT([{ op: "speed", factor: 2 }, intro]).args);
    expect(g).toContain("[0:a]atempo=2,aresample=48000,aformat=channel_layouts=stereo[p1a]");
  });

  it("appends an outro without moving the timeline, and stacks with an intro", () => {
    const p = planT([{ op: "scale", width: 640 }, intro, outro]);
    const g = graphOf(p.args);
    expect(g).toContain("[p1]setsar=1,format=yuv420p[p2v]");
    expect(g).toContain("[p2v][p2a][p2c][p2s]concat=n=2:v=1:a=1[p2][p2m]");
    expect(g).toContain("[p1m]aresample=48000");
    expect(p.durationSec).toBe(25);
    expect(p.timeOps).toEqual([{ op: "shift", sec: 2 }]);
  });

  it("concatenates video only when the input has no audio", () => {
    const p = planT([{ op: "scale", width: 640 }, intro], { ...SRC, hasAudio: false });
    expect(graphOf(p.args)).toContain("[p1c][p1v]concat=n=2:v=1:a=0[p1]");
    expect(p.args).not.toContain("[p1m]");
  });

  it("lays music and an export over the cards", () => {
    const p = planT([{ op: "scale", width: 640 }, intro, { op: "music", music: "bed.mp3" }, { op: "export_preset", platform: "youtube" }]);
    const g = graphOf(p.args);
    expect(g).toContain("atrim=end=22,"); // the music covers the card too
    expect(g).toMatch(/\[p1m\]\[mmusic\]amix=/);
  });

  it("must come after the edits", () => {
    expect(() => planT([{ op: "scale", width: 640 }, intro, { op: "crop", x: 0, y: 0, width: 100, height: 100 }])).toThrow(
      "step 2: title_card goes after the edits",
    );
  });
});

describe("pipeline tool description (#478)", () => {
  it("names every op the planner has, and no other", () => {
    // The list is ordered by hand for readers, so it is checked, not generated.
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "mcp-tools.json"), "utf8")) as Array<{ name: string; description: string }>;
    const description = manifest.find((t) => t.name === "pipeline")!.description;
    const listed = /\(([^)]*)\)/.exec(description)![1]!.split(/,\s*|\s+or\s+/).map((w) => w.replace(/^(then optionally)\s+/, "").trim());
    expect([...listed].sort()).toEqual([...PIPELINE_OPS].sort());
  });
});
