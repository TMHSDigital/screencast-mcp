/**
 * The pipeline narrate step (#524): lines on the source's clock are moved
 * through earlier cuts and speed changes, fit "freeze" holds the frame so a
 * line finishes, the original audio is ducked under the voice, and a dry run
 * plans with estimated lengths without speaking. The planner is pure; the
 * dry run goes through the tool, which never synthesizes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { planPipeline, type NarrationAssets, type PipelineStep } from "../utils/pipeline.js";
import { stepEffect } from "../utils/stepEffects.js";
import { binaryWorks, runCapture, runFfmpeg } from "../utils/ffmpeg.js";
import { prepareAssets } from "../utils/pipelineRun.js";

const SRC: { width: number; height: number; fps: number; durationSec: number | null; hasAudio: boolean } = { width: 320, height: 240, fps: 30, durationSec: 20, hasAudio: true };
const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1]!;

const narration = (lines: Array<[number, number]>): NarrationAssets => ({
  lines: lines.map(([t, durationSec], k) => ({ t, text: `line ${k}`, file: `l${k}.wav`, durationSec })),
  voice: "Test Voice",
});

function plan(steps: PipelineStep[], lines: Array<[number, number]>, src = SRC) {
  const at = steps.findIndex((s) => s.op === "narrate");
  return planPipeline("in.mp4", "out.mp4", steps, src, {}, "standard", { narration: { [at]: narration(lines) } });
}

const narrate = (over: Partial<Extract<PipelineStep, { op: "narrate" }>> = {}): PipelineStep => ({ op: "narrate", lines: [{ text: "x" }], ...over });

describe("pipeline narrate step (#524)", () => {
  it("lays each line in at its time, ducks the audio under it, and keeps the length", () => {
    const p = plan([narrate()], [[2, 1.5], [6, 1]]);
    const g = graphOf(p.args);
    expect(p.args.filter((a) => a === "-i")).toHaveLength(3);
    expect(p.args).toContain("l0.wav");
    expect(g).toContain("volume=0.25:enable='between(t,2,3.5)+between(t,6,7)'");
    expect(g).toContain("adelay=delays=2000:all=1");
    expect(g).toContain("adelay=delays=6000:all=1");
    expect(g).toContain("amix=inputs=3");
    expect(p.durationSec).toBe(20);
    expect(p.summary).toEqual(["narrate 2 line(s), Test Voice"]);
    expect(p.warnings).toEqual([]);
  });

  it("moves source times through an earlier cut and speed change", () => {
    const p = plan([{ op: "cut", ranges: [{ start: 0, end: 4 }] }, { op: "speed", factor: 2 }, narrate()], [[10, 1]]);
    // 10 s in the source: 6 s after the cut, 3 s at double speed.
    expect(graphOf(p.args)).toContain("adelay=delays=3000:all=1");
  });

  it("drops a line an earlier cut removed, and says so", () => {
    const p = plan([{ op: "trim", start: 5, end: 15 }, narrate()], [[2, 1], [8, 1]]);
    expect(p.summary.at(-1)).toBe("narrate 1 line(s), Test Voice");
    expect(p.warnings).toEqual(["Step 2: 1 narrate line(s) fall outside the video after the earlier steps and are not spoken."]);
  });

  it("only warns about overruns by default", () => {
    const p = plan([narrate()], [[2, 3], [4, 1], [19, 2]]);
    expect(p.durationSec).toBe(20);
    expect(p.warnings).toHaveLength(2);
    expect(p.warnings[0]).toMatch(/^Step 1: Line at 2s "line 0" runs 1s past the next line \(4s\); they overlap/);
    expect(p.warnings[1]).toMatch(/Line at 19s "line 2" runs 1s past the end of the video and is cut off/);
  });

  it("with fit freeze, holds the frame so every line finishes", () => {
    const p = plan([narrate({ fit: "freeze" })], [[2, 3], [4, 1], [19, 2]]);
    const g = graphOf(p.args);
    // A 1 s hold at 4 s pushes the second line to 5 s and the third to 20 s; the end gets 1 s more.
    expect(g).toContain("tpad=start_mode=clone:start_duration=1[p0z0b1]");
    expect(g).toContain("tpad=stop_mode=clone:stop=-1,trim=end=22[p0z1v]");
    expect(g).toContain("adelay=delays=5000:all=1");
    expect(g).toContain("adelay=delays=20000:all=1");
    expect(p.durationSec).toBe(22);
    expect(p.timeOps).toEqual([{ op: "shift", sec: 1, at: 4 }, { op: "shift", sec: 1, at: 21 }]);
    expect(p.warnings).toEqual([]);
    expect(p.summary).toEqual(["narrate 3 line(s), Test Voice, 2 hold(s) so lines fit"]);
    expect(stepEffect(narrate({ fit: "freeze" })).clock).toBe("other");
    expect(stepEffect(narrate()).clock).toBe("none");
  });

  it("speaks over silence when the video has no audio, and does not duck", () => {
    const p = plan([narrate()], [[1, 1]], { ...SRC, hasAudio: false });
    const g = graphOf(p.args);
    expect(g).toContain("anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=20[p0q]");
    expect(g).not.toContain("volume=0.25");
    expect(p.args).toContain("[aout]");
  });

  it("leaves the audio alone with duck: false", () => {
    expect(graphOf(plan([narrate({ duck: false })], [[2, 1]]).args)).not.toContain("volume=0.25");
  });

  it("refuses when every line was cut away, and over silence of unknown length", () => {
    expect(() => plan([{ op: "trim", start: 10, end: 15 }, narrate()], [[2, 1]])).toThrow("step 2: no narrate line falls inside the video as it is at this step.");
    expect(() => plan([narrate()], [[2, 1]], { ...SRC, hasAudio: false, durationSec: null })).toThrow("narrate over a video without audio needs its length");
  });

  it("caps a hold at 60 s and still warns about the rest", () => {
    const p = plan([narrate({ fit: "freeze" })], [[19, 90]]);
    expect(graphOf(p.args)).toContain("tpad=stop_mode=clone:stop=-1,trim=end=80");
    expect(p.durationSec).toBe(80);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toMatch(/runs 29s past the end of the video/);
  });

  it("refuses to speak off Windows, outside a dry run", async () => {
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const req = { input: "in.mp4", warnings: [] as string[] } as unknown as Parameters<typeof prepareAssets>[1];
      await expect(prepareAssets([narrate({ lines: [{ t: 1, text: "Hi" }] })], req, tmpdir(), false)).rejects.toThrow("step 1: narrate speaks with the Windows speech engine");
      // A dry run still plans, with estimated lengths.
      expect((await prepareAssets([narrate({ lines: [{ t: 1, text: "Hi" }] })], req, tmpdir(), true)).narration[0]!.estimated).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", { value: real });
    }
  });

  it("refuses timing changes after it, and an unprepared step", () => {
    expect(() => plan([narrate(), { op: "speed", factor: 2 }], [[1, 1]])).toThrow(/step 1: narrate must come after every timing change; step 2 \(speed\)/);
    expect(() => plan([narrate(), { op: "scale", width: 160 }], [[1, 1]])).not.toThrow();
    expect(() => planPipeline("in.mp4", "out.mp4", [narrate()], SRC)).toThrow("narrate has no spoken lines prepared");
  });
});

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

describe.skipIf(!(binaryWorks(FFMPEG) && binaryWorks(FFPROBE)))("pipeline narrate graphs run through real ffmpeg (#540)", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-pnarrate-run-"));
  const withAudio = join(dir, "av.mp4");
  const silent = join(dir, "v.mp4");
  // Sine tones stand in for spoken lines, so this needs no speech engine.
  const tone = (name: string, sec: number) => join(dir, `${name}-${sec}.wav`);
  const streams = async (f: string) => {
    const r = await runCapture(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", f]);
    const s = JSON.parse(r.stdout).streams as Array<{ codec_type: string; duration: string }>;
    return Object.fromEntries(s.map((x) => [x.codec_type, Number(x.duration)])) as { video: number; audio?: number };
  };
  const render = async (input: string, out: string, src: typeof SRC, step: PipelineStep, lines: Array<[number, number]>) => {
    const n: NarrationAssets = { voice: "tone", lines: lines.map(([t, d], k) => ({ t, text: `l${k}`, file: tone(`l${k}`, d), durationSec: d })) };
    const p = planPipeline(input, join(dir, out), [step], src, {}, "draft", { narration: { 0: n } });
    await runFfmpeg(p.args);
    return { p, s: await streams(join(dir, out)) };
  };

  beforeAll(async () => {
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6:r=48000", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", withAudio]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=30:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", silent]);
    for (const [k, d] of [[0, 1], [1, 1], [0, 3], [2, 2]] as const) await runFfmpeg(["-y", "-f", "lavfi", "-i", `sine=f=${600 + k * 200}:d=${d}:r=48000`, tone(`l${k}`, d)]);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const SIX = { width: 160, height: 120, fps: 30, durationSec: 6, hasAudio: true };

  it("mixes two lines over the audio and keeps the length", async () => {
    const { s } = await render(withAudio, "two.mp4", SIX, narrate(), [[1, 1], [3, 1]]);
    expect(s.video).toBeCloseTo(6, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
  });

  it("holds the frame mid-video and at the end with fit freeze, video and audio alike", async () => {
    // Line 0 (1-4 s) runs into line 1 at 3 s: a 1 s hold there. Line 2 then
    // runs 6-8 s on what is now a 7 s video: a 1 s hold at the end (#539).
    const { p, s } = await render(withAudio, "fit.mp4", SIX, narrate({ fit: "freeze" }), [[1, 3], [3, 1], [5, 2]]);
    expect(p.timeOps.length).toBe(2);
    expect(s.video).toBeCloseTo(p.durationSec!, 0);
    expect(Math.abs(s.video - p.durationSec!)).toBeLessThan(0.1);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
  });

  it("gives a video without audio a voice track of its length", async () => {
    const { s } = await render(silent, "silent.mp4", { ...SIX, hasAudio: false }, narrate(), [[1, 1]]);
    expect(s.audio).toBeDefined();
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
  });
});

describe.skipIf(!(binaryWorks(FFMPEG) && binaryWorks(FFPROBE)))("pipeline narrate dry run through the tool (#524)", () => {
  const home = mkdtempSync(join(tmpdir(), "sc-pnarrate-"));
  let client: Client;
  const src = join(home, "src.mp4");

  beforeAll(async () => {
    process.env.SCREENCAST_HOME = home;
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src]);
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "pnarrate-test", version: "0" });
    await client.connect(b);
  }, 60_000);
  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("plans with estimated lengths and speaks nothing", async () => {
    const res = await client.callTool({
      name: "pipeline",
      arguments: { input: src, dryRun: true, steps: [{ op: "narrate", lines: [{ t: 1, text: "Open the settings page." }], fit: "freeze" }] },
    });
    const data = res.structuredContent as { steps: string[]; ffmpegArgs: string[] };
    expect(res.isError ?? false).toBe(false);
    expect(data.steps).toEqual(["narrate 1 line(s), default voice (lengths estimated in a dry run)"]);
    expect(data.ffmpegArgs).toContain("<narrate 0.0.wav>");
  });

  it("names the step when a marker is missing", async () => {
    const res = await client.callTool({ name: "pipeline", arguments: { input: src, dryRun: true, steps: [{ op: "narrate", lines: [{ marker: "Nope", text: "Hi" }] }] } });
    expect(res.isError).toBe(true);
    expect((res.content as Array<{ text?: string }>)[0]!.text).toMatch(/step 1: lines\[0\]: no marker labelled "Nope"/);
  });
});
