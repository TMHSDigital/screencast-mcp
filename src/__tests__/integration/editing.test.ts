/**
 * The editing-parity ops (#417-#430) against real ffmpeg: each renders, keeps
 * video and audio the same length, and does what it says to the pixels.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, hasFilter, probeMedia, runCapture, runFfmpeg, runFfmpegBuffer } from "../../utils/ffmpeg.js";
import { hasEncoder } from "../../utils/export.js";
import { readMarkers, writeMarkers } from "../../utils/chapters.js";
import { editSpecPath } from "../../utils/editSpec.js";
import { decodeQr } from "../qrDecode.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);

const home = mkdtempSync(join(tmpdir(), "sc-editing-it-"));
process.env.SCREENCAST_HOME = home;
const p = (name: string) => join(home, name);

export async function streams(f: string): Promise<{ video: number; audio?: number }> {
  const r = await runCapture(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", f]);
  const s = JSON.parse(r.stdout).streams as Array<{ codec_type: string; duration: string }>;
  return Object.fromEntries(s.map((x) => [x.codec_type, Number(x.duration)])) as { video: number; audio?: number };
}

/** The frame at `t`, scaled to 32x24 gray. */
const frame = (f: string, t: number) =>
  runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", f, "-frames:v", "1", "-vf", "scale=32:24,format=gray", "-f", "rawvideo", "-"]);
/** The frame at `t`, scaled to 8x6 RGB. */
export const rgb = (f: string, t: number) =>
  runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", f, "-frames:v", "1", "-vf", "scale=8:6,format=rgb24", "-f", "rawvideo", "-"]);
/** Frames `from`..`to` (by index, inclusive), scaled to w x h in `fmt`, decoded
 * in one pass. Unlike a seek by timestamp, which can land on the same frame
 * twice or skip one depending on the build (#514), this gives the same frames
 * on every build and runner. */
const framesByIndex = async (f: string, from: number, to: number, w = 32, h = 24, fmt: "gray" | "rgb24" = "gray") => {
  const buf = await runFfmpegBuffer([
    "-v", "error", "-i", f, "-vf", `select='between(n,${from},${to})',scale=${w}:${h},format=${fmt}`, "-fps_mode", "passthrough", "-f", "rawvideo", "-",
  ]);
  const size = w * h * (fmt === "gray" ? 1 : 3);
  return Array.from({ length: Math.floor(buf.length / size) }, (_, i) => buf.subarray(i * size, (i + 1) * size));
};
const mean = (b: Buffer) => b.reduce((s, v) => s + v, 0) / b.length;
const meanDiff = (a: Buffer, b: Buffer) => a.reduce((s, v, i) => s + Math.abs(v - (b[i] ?? 0)), 0) / a.length;

describe.skipIf(!AVAILABLE)("editing ops against real ffmpeg", { timeout: 300_000 }, () => {
  const src = p("src.mp4"); // 6 s moving test pattern with a tone
  let client: Client;

  beforeAll(async () => {
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src,
    ]);
    const { createServer } = await import("../../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    client = new Client({ name: "editing-it", version: "0.0.0" });
    await client.connect(clientSide);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (res.isError) throw new Error(text);
    return JSON.parse(text) as Record<string, unknown>;
  }

  it("a .webp still is an image to callout, redact_region and backdrop alike, written under edits/ (#501)", async () => {
    const shot = p("shot.webp");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=1", "-frames:v", "1", shot]);
    const results = [
      await call("callout", { input: shot, items: [{ type: "box", x: 10, y: 10, width: 60, height: 40 }] }),
      await call("redact_region", { input: shot, regions: [{ x: 10, y: 10, width: 60, height: 40 }] }),
      await call("backdrop", { input: shot }),
    ];
    for (const r of results) {
      const out = String(r.outputPath);
      // One image, not a one-frame video, and in the folder every edit goes to.
      expect(out).toMatch(/[\\/]edits[\\/][^\\/]+\.png$/);
      const info = await probeMedia(out);
      expect(info.videoCodec).toBe("png");
      expect(info.width).toBeGreaterThanOrEqual(320);
    }
    // A % in a .webp output name is kept, as for every other still.
    const named = p("50%done.webp");
    expect((await call("callout", { input: shot, items: [{ type: "box", x: 10, y: 10, width: 60, height: 40 }], output: named })).outputPath).toBe(named);
    expect(existsSync(named)).toBe(true);
    await expect(call("backdrop", { input: shot, output: p("shot-out.mp4") })).rejects.toThrow(/An image input writes an image/);
  });

  it("fade dips to black mid-video and fades the ends (#420)", async () => {
    const out = p("fade.mp4");
    await call("pipeline", { input: src, output: out, steps: [{ op: "fade", in: 0.5, out: 0.5 }, { op: "fade", at: 3, duration: 1 }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(6, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
    expect(mean(await frame(out, 3))).toBeLessThan(25);
    expect(mean(await frame(out, 0))).toBeLessThan(25);
    expect(mean(await frame(out, 1.5))).toBeGreaterThan(60);
  });

  it("cut removes middle ranges from video and audio together (#375)", async () => {
    const out = p("cut.mp4");
    await call("pipeline", { input: src, output: out, steps: [{ op: "cut", ranges: [{ start: 4, end: 5 }, { start: 1, end: 2.5 }, { start: 2, end: 3 }] }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(3, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
    // Output 1.5 s is source 3.5 s (0-1 kept, 1-3 cut, then 3-4 kept).
    expect(meanDiff(await frame(out, 1.5), await frame(src, 3.5))).toBeLessThan(6);
  });

  it("applies a saved edit to a new take with retarget (#403)", async () => {
    const take2 = p("take2.mp4"); // a second, shorter take
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=4", "-f", "lavfi", "-i", "sine=f=330:d=4:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", take2,
    ]);
    const first = p("take1-edit.mp4");
    await call("pipeline", { input: src, output: first, steps: [{ op: "trim", start: 1, end: 5 }, { op: "color", preset: "warm" }] });
    const spec = `${first}.edit.json`;
    await expect(call("pipeline", { fromEdit: spec, input: take2, output: p("x.mp4") })).rejects.toThrow(/retarget/);
    // The trim ends past the new take: all refuses, style keeps the grade.
    await expect(call("pipeline", { fromEdit: spec, input: take2, retarget: "all", output: p("x.mp4") })).rejects.toThrow(/past the end of the new source/);
    const styled = p("take2-style.mp4");
    const r = await call("pipeline", { fromEdit: spec, input: take2, retarget: "style", output: styled });
    expect(JSON.stringify(r.warnings)).toContain("left out the steps tied to the first take: trim");
    expect((await streams(styled)).video).toBeCloseTo(4, 0);
    // Given steps fix what does not fit, before the check.
    const fixed = p("take2-all.mp4");
    await call("pipeline", { fromEdit: spec, input: take2, retarget: "all", steps: [{ op: "trim", start: 1, end: 3 }], output: fixed });
    expect((await streams(fixed)).video).toBeCloseTo(2, 0);
  });

  it("trims and exports a GIF between markers (#402)", async () => {
    const marked = p("marked.mp4");
    await runFfmpeg(["-y", "-i", src, "-c", "copy", marked]);
    writeMarkers(marked, [{ t: 1.5, label: "Open menu" }, { t: 4, label: "Crash" }]);
    const out = p("between.mp4");
    await call("trim", { input: marked, startMarker: "open menu", endMarker: "Crash", output: out });
    expect((await streams(out)).video).toBeCloseTo(2.5, 0);
    await expect(call("trim", { input: marked, startMarker: "nope", output: p("n.mp4") })).rejects.toThrow(/Markers: "Open menu", "Crash"/);
    // No start means from the beginning (#641).
    const head = p("head.mp4");
    await call("trim", { input: marked, endMarker: "Open menu", output: head });
    expect((await streams(head)).video).toBeCloseTo(1.5, 0);
    const gif = p("between.gif");
    await call("export_gif", { input: marked, startMarker: "Open menu", endMarker: "Crash", output: gif });
    expect(statSync(gif).size).toBeGreaterThan(0);
  });

  it("freeze holds one frame and lengthens video and audio (#420)", async () => {
    const out = p("freeze.mp4");
    await call("pipeline", { input: src, output: out, steps: [{ op: "freeze", at: 2, duration: 2 }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(8, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
    expect(meanDiff(await frame(out, 2.3), await frame(out, 3.6))).toBeLessThan(2);
    expect(meanDiff(await frame(out, 4.5), await frame(src, 2.5))).toBeLessThan(6);
  });

  it("a freeze at the end after an earlier freeze lengthens the video too (#539)", async () => {
    const out = p("freeze-end.mp4");
    await call("pipeline", { input: src, output: out, steps: [{ op: "freeze", at: 2, duration: 3 }, { op: "freeze", at: 9, duration: 2 }] });
    const s = await streams(out);
    // 6 s + 3 s + 2 s: the end hold used to be dropped from the picture.
    expect(s.video).toBeCloseTo(11, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
    expect(meanDiff(await frame(out, 9.5), await frame(out, 10.8))).toBeLessThan(2);
  });

  it("a freeze inside the last frame's interval lengthens the video too (#549)", async () => {
    const tenFps = p("ten-fps.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=10", "-f", "lavfi", "-i", "sine=f=440:d=10:r=48000", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", tenFps]);
    const out = p("freeze-last.mp4");
    await call("pipeline", { input: tenFps, output: out, steps: [{ op: "freeze", at: 9.95, duration: 3 }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(13, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
  });

  it("reverse plays a range backwards in place (#420)", async () => {
    const out = p("reverse.mp4");
    await call("pipeline", { input: src, output: out, steps: [{ op: "reverse", start: 1, end: 3 }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(6, 0);
    // 1.5 s into the output is 2.5 s into the source.
    expect(meanDiff(await frame(out, 1.5), await frame(src, 2.5))).toBeLessThan(6);
    expect(meanDiff(await frame(out, 4.5), await frame(src, 4.5))).toBeLessThan(6);
  });
  it("color grades with eq and a LUT, and only inside its window (#418)", async () => {
    // A 2-point LUT that swaps red and blue.
    const lut = p("swap.cube");
    const rows: string[] = [];
    for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) rows.push(`${b} ${g} ${r}`);
    writeFileSync(lut, `LUT_3D_SIZE 2\n${rows.join("\n")}\n`);
    const red = p("red.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:r=30:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", red]);
    const out = p("color.mp4");
    await call("pipeline", { input: red, output: out, steps: [{ op: "color", lut, start: 1.5 }] });
    const before = await rgb(out, 0.5);
    const after = await rgb(out, 2.5);
    expect(before[0]!).toBeGreaterThan(150);
    expect(before[2]!).toBeLessThan(80);
    expect(after[2]!).toBeGreaterThan(150);
    expect(after[0]!).toBeLessThan(80);
    const bw = p("bw.mp4");
    await call("pipeline", { input: red, output: bw, steps: [{ op: "color", preset: "bw" }] });
    const g = await rgb(bw, 1);
    expect(Math.abs(g[0]! - g[2]!)).toBeLessThan(12);
  });

  it("transform rotates and mirrors, and enhance renders every filter (#419)", async () => {
    // Left half white, right half black.
    const half = p("half.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=black:s=160x120:r=30:d=2",
      "-vf", "drawbox=x=0:y=0:w=80:h=120:color=white:t=fill", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", half,
    ]);
    const out = p("turned.mp4");
    const r = await call("pipeline", { input: half, output: out, steps: [{ op: "transform", rotate: 90 }] });
    expect([r.width, r.height]).toEqual([120, 160]);
    // Turned clockwise, the white left half is now on top.
    const f = await rgb(out, 1);
    expect(f[0]!).toBeGreaterThan(200);
    expect(f.at(-1)!).toBeLessThan(50);
    const flipped = p("flipped.mp4");
    await call("pipeline", { input: half, output: flipped, steps: [{ op: "transform", flipH: true, straighten: 3 }] });
    const g = await rgb(flipped, 1);
    expect(g[0]!).toBeLessThan(50);
    expect(g[3 * 7]!).toBeGreaterThan(200);
    const clean = p("enhanced.mp4");
    await call("pipeline", { input: src, output: clean, steps: [{ op: "enhance", sharpen: 0.5, denoise: "medium", stabilize: true, deinterlace: true }] });
    expect((await streams(clean)).video).toBeCloseTo(6, 0);
  });

  it.skipIf(!AVAILABLE || !hasFilter("vidstabdetect") || !hasFilter("vidstabtransform"))("stabilizes in two passes with vidstab and removes its motion file (#432)", async () => {
    // One textured frame held for 3 s, seen through a window that jitters.
    const shaky = p("shaky.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=400x300:r=30:d=3",
      "-vf", "trim=end_frame=1,loop=loop=89:size=1,setpts=N/30/TB,crop=320:240:'40+12*sin(n*1.3)':'30+10*cos(n*1.7)'",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", shaky,
    ]);
    const trfs = () =>
      readdirSync(tmpdir())
        .filter((d) => d.startsWith("screencast-pipeline-"))
        .flatMap((d) => {
          try {
            return readdirSync(join(tmpdir(), d)).filter((f) => f.endsWith(".trf"));
          } catch {
            return [];
          }
        });
    const out = p("steady.mp4");
    const args = { input: shaky, output: out, steps: [{ op: "enhance", stabilize: true }] };
    // ffmpeg crashed here once in CI with an access violation (0xC0000005,
    // #519): 1 in about 426 runs of this test, and 0 in 3,060 loops of the
    // same two passes on the same build, locally and on windows-latest. So
    // that crash alone gets one more try, and leaves a warning on the CI run;
    // twice in a row, or any other failure, still fails the test.
    const r = await call("pipeline", args).catch(async (err: Error) => {
      if (!/ffmpeg failed \(exit 3221225477\)/.test(err.message)) throw err;
      // Straight to stdout: vitest drops console output of a passing test, and
      // GitHub reads this line from the step log as an annotation.
      process.stdout.write(`\n::warning title=ffmpeg crashed in the vidstab test (#519)::${err.message.split("\n")[0]?.replace(/:$/, "")}, retrying once\n`);
      return call("pipeline", args);
    });
    expect(r.stabilize).toBe("vidstab");
    expect(r.processes).toBe(2);
    expect(r.steps).toEqual(["enhance stabilize (vidstab, two-pass)"]);
    expect((await streams(out)).video).toBeCloseTo(3, 0);
    expect(trfs()).toEqual([]);
    // How much the picture moves from one frame to the next, across the
    // clip: consecutive frames 18..39 by index (21 pairs), the same on every
    // build. Grabbing pairs by timestamp could land twice on one frame or skip
    // one, and made the measure swing from run to run (#514).
    const jitter = async (f: string) => {
      const fr = await framesByIndex(f, 18, 39);
      expect(fr).toHaveLength(22);
      let sum = 0;
      for (let i = 1; i < fr.length; i++) sum += meanDiff(fr[i - 1]!, fr[i]!);
      return sum / (fr.length - 1);
    };
    expect(await jitter(out)).toBeLessThan((await jitter(shaky)) * 0.85);

    const old = p("deshaken.mp4");
    const d = await call("pipeline", { input: shaky, output: old, steps: [{ op: "enhance", stabilize: true, method: "deshake" }] });
    expect(d.stabilize).toBe("deshake");
    expect(d.processes).toBe(1);
    const dry = await call("pipeline", { input: shaky, dryRun: true, steps: [{ op: "enhance", stabilize: true, method: "vidstab" }] });
    expect((dry.ffmpegArgs as string[]).join(" ")).toContain("vidstabtransform=input=<stabilize 1.trf>");
  });

  it("eases a fast-forward, slows down with blended frames, and converts fps (#421)", async () => {
    const out = p("ramp.mp4");
    const r = await call("pipeline", { input: src, output: out, steps: [{ op: "speed", segments: [{ start: 1, end: 5, factor: 4, ease: 1 }] }] });
    const s = await streams(out);
    expect(s.video).toBeCloseTo(r.durationSec as number, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.2);
    expect(s.video).toBeGreaterThan(3); // sharp 4x would give 3 s; easing keeps more
    expect(s.video).toBeLessThan(5);
    const slow = p("slow.mp4");
    await call("pipeline", { input: src, output: slow, steps: [{ op: "trim", start: 0, end: 2 }, { op: "speed", factor: 0.5, interpolate: "blend" }, { op: "fps", fps: 24 }] });
    const probe = await runCapture(FFPROBE, ["-v", "error", "-select_streams", "v", "-count_frames", "-show_entries", "stream=nb_read_frames,r_frame_rate", "-of", "csv=p=0", slow]);
    const [rate, frames] = probe.stdout.trim().split(",");
    expect(rate).toBe("24/1");
    expect(Number(frames)).toBeGreaterThan(90);
  });

  it("mixes audio: channel fix, mute, envelope, added file, replacement, offset (#426)", async () => {
    // A tone on the left channel only.
    const left = p("left.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6:r=48000",
      "-filter_complex", "[1:a]pan=stereo|c0=c0|c1=0*c0[a]", "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", left,
    ]);
    const fx = p("fx.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=f=1000:d=1:r=48000", fx]);
    const out = p("mixed.mp4");
    const step = {
      op: "audio", channels: "left", offset: 0.1, enhance: "voice",
      mute: [{ start: 1, end: 2 }], volume: [{ t: 0, gain: 0 }, { t: 4, gain: -6 }],
      add: [{ file: fx, at: 1.5 }], replace: { file: fx, start: 5, end: 5.5 },
    };
    await call("pipeline", { input: left, output: out, steps: [step] });
    const s = await streams(out);
    if (Math.abs((s.audio ?? 0) - s.video) >= 0.15) {
      // #521: one Windows CI run produced an almost empty audio track. Keep
      // the evidence for the next time: every stream of the input and the
      // output, and the ffmpeg command the pipeline ran.
      const show = async (f: string) => (await runCapture(FFPROBE, ["-v", "error", "-show_streams", "-of", "compact", f])).stdout;
      const plan = await call("pipeline", { input: left, output: p("mixed-plan.mp4"), dryRun: true, steps: [step] });
      process.stdout.write(`\n#521 diagnostics\ninput:\n${await show(left)}\noutput:\n${await show(out)}\nplan: ${JSON.stringify(plan)}\n`);
    }
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.15);
    // Per-channel RMS in a window: the right channel now carries the tone; the muted second only has the added file.
    const rms = async (from: number, dur: number, ch: string) => {
      const r = await runCapture(FFMPEG, ["-v", "info", "-ss", String(from), "-t", String(dur), "-i", out, "-af", `pan=mono|c0=${ch},astats=metadata=0:reset=0`, "-f", "null", "-"]);
      const v = /RMS level dB:\s*(-?[\d.]+|-inf)/.exec(r.stderr)?.[1];
      return v === undefined || v === "-inf" ? -200 : Number(v);
    };
    expect(await rms(0.3, 0.5, "c1")).toBeGreaterThan(-40);
    expect(await rms(1.1, 0.3, "c0")).toBeLessThan(-60);
    expect(await rms(1.6, 0.3, "c0")).toBeGreaterThan(-40);
  });

  it("burns word-by-word captions with the tool and in a pipeline (#424)", async () => {
    const gray = p("gray.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=30:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", gray]);
    const srt = p("words.srt");
    writeFileSync(srt, "1\n00:00:00,500 --> 00:00:01,000\nHELLO\n\n2\n00:00:01,000 --> 00:00:01,600\nWORLD\n");
    const out = p("karaoke.mp4");
    await call("burn_subtitles", { input: gray, subtitles: srt, style: "karaoke", output: out });
    const full = (f: string, t: number) =>
      runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", f, "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "-"]);
    // Gray is ~128 everywhere; drawn white text is not.
    expect(Math.max(...(await full(out, 0.8)))).toBeGreaterThan(200);
    expect(Math.max(...(await full(out, 2.8)))).toBeLessThan(160);
    const piped = p("pop.mp4");
    const r = await call("pipeline", { input: gray, output: piped, steps: [{ op: "scale", width: 160 }, { op: "burn_subtitles", subtitles: srt, style: "pop", maxWords: 2 }] });
    expect(r.steps).toEqual(["scale to 160x120", "burn_subtitles from a file, pop word-by-word"]);
    const at = await full(piped, 1.2);
    expect(Math.max(...at)).toBeGreaterThan(200);
  });

  it("overlay layers: placed, faded, keyframed, popped, ken burns and blended, in one pass (#422)", async () => {
    const base = p("base.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", base]);
    const red = p("red.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=80x60", "-frames:v", "1", red]);
    const clip = p("blue.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=blue:s=64x48:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
    const out = p("layers.mp4");
    const r = await call("pipeline", {
      input: base,
      output: out,
      steps: [{
        op: "overlay",
        layers: [
          { file: red, x: 0, y: 0, start: 1, end: 3, enter: "fade" },
          { file: clip, x: 200, y: 100, keyframes: [{ t: 0, x: 200 }, { t: 2, x: 20, ease: "linear" }] },
          { file: red, x: 160, y: 0, enter: "pop", transition: 0.5 },
          { file: red, x: 0, y: 160, width: 80, kenBurns: { from: { x: 0, y: 0, width: 80, height: 60 }, to: { x: 20, y: 15, width: 40, height: 30 } } },
          { file: red, x: 240, y: 160, blend: "multiply" },
        ],
      }],
    });
    expect(r.durationSec).toBeCloseTo(4, 0);
    expect((await streams(out)).video).toBeCloseTo(4, 0);
    const px = async (t: number, x: number, y: number) => {
      const b = await runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", out, "-frames:v", "1", "-vf", `crop=2:2:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"]);
      return [b[0]!, b[1]!, b[2]!];
    };
    // The faded layer is absent before its start and red after the fade.
    expect((await px(0.5, 40, 30))[1]).toBeGreaterThan(200);
    expect((await px(2, 40, 30))[1]).toBeLessThan(80);
    // The blue clip moved left: at 3 s it is at x = 20.
    expect((await px(3, 30, 120))[2]).toBeGreaterThan(150);
    expect((await px(3, 230, 120))[1]).toBeGreaterThan(200); // white again where it started
    // Multiply of red over white is red.
    const m = await px(2, 270, 190);
    expect(m[0]).toBeGreaterThan(180);
    expect(m[1]).toBeLessThan(80);
    // Ken Burns and pop draw red where they sit.
    expect((await px(3.5, 40, 190))[1]).toBeLessThan(80);
    expect((await px(3.5, 200, 30))[1]).toBeLessThan(80);
  });

  it("overlay layers never run the output past the footage: late stills, long and looped videos (#444)", async () => {
    const base = p("base444.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", base]);
    const red = p("red444.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=80x60", "-frames:v", "1", red]);
    const clip = (name: string, d: number) => runFfmpeg(["-y", "-f", "lavfi", "-i", `color=c=blue:s=64x48:r=30:d=${d}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", name]);
    const long = p("long444.mp4");
    const short = p("short444.mp4");
    await clip(long, 7);
    await clip(short, 1);
    const run = async (name: string, layers: unknown[]) => {
      const out = p(name);
      const r = await call("pipeline", { input: base, output: out, steps: [{ op: "overlay", layers }] });
      expect(r.durationSec).toBeCloseTo(4, 0);
      expect(Math.abs((await streams(out)).video! - 4)).toBeLessThan(0.2);
      return out;
    };
    // start + end is past the footage's end; so is start alone with no end.
    await run("late-still.mp4", [{ file: red, x: 0, y: 0, start: 2, end: 3.5 }, { file: red, x: 100, y: 0, start: 3 }]);
    await run("long-video.mp4", [{ file: long, x: 0, y: 0 }]);
    await run("looped-video.mp4", [{ file: short, x: 0, y: 0, loop: true }]);
    // A video layer shorter than the footage still holds its last frame, and does not cut the output short.
    const held = await run("short-video.mp4", [{ file: short, x: 0, y: 0 }]);
    const b = await runFfmpegBuffer(["-v", "error", "-ss", "3", "-i", held, "-frames:v", "1", "-vf", "crop=2:2:10:10,format=rgb24", "-f", "rawvideo", "-"]);
    expect(b[2]!).toBeGreaterThan(200);
    expect(b[0]!).toBeLessThan(60);
  });

  it("webcam framing: chroma key, rounded corners, border and shadow (#425)", async () => {
    const base = p("white.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", base]);
    // A presenter (red square) on a green screen.
    const cam = p("greenscreen.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=0x00ff00:s=100x80:r=30:d=2", "-vf", "drawbox=x=30:y=20:w=40:h=40:color=red:t=fill",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", cam,
    ]);
    const out = p("framed.mp4");
    await call("pipeline", {
      input: base,
      output: out,
      steps: [{
        op: "overlay",
        layers: [
          { file: cam, x: 10, y: 10, key: { color: "#00ff00" }, shadow: true },
          { file: cam, x: 180, y: 120, shape: "rounded", radius: 20, border: { width: 6, color: "#0000ff" } },
        ],
      }],
    });
    const px = async (x: number, y: number) => {
      const b = await runFfmpegBuffer(["-v", "error", "-ss", "1", "-i", out, "-frames:v", "1", "-vf", `crop=2:2:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"]);
      return [b[0]!, b[1]!, b[2]!];
    };
    // Keyed: the green is gone (white shows), the presenter stays red.
    const keyed = await px(15, 15);
    expect(keyed[1]).toBeGreaterThan(200);
    expect(keyed[0]).toBeGreaterThan(200);
    expect((await px(55, 45))[1]).toBeLessThan(80);
    // Rounded corner is see-through; the border is blue; the inside is green.
    expect((await px(176, 116))[1]).toBeGreaterThan(200);
    expect((await px(230, 116))[2]).toBeGreaterThan(180);
    expect((await px(190, 160))[1]).toBeGreaterThan(150);
  });

  it("encode: a two-pass size target, and other codecs and containers (#428)", async () => {
    const out = p("sized.mp4");
    const r = await call("pipeline", { input: src, output: out, steps: [{ op: "scale", width: 320 }], encode: { maxBytes: 400_000 } });
    expect(r.encode).toMatch(/libx264 \(\d+ kbps, two-pass\)/);
    const size = statSync(out).size;
    expect(size).toBeLessThanOrEqual(400_000 * 1.05);
    expect(size).toBeGreaterThan(400_000 * 0.6);
    // Some builds (the pinned windows-arm64 one) lack an encoder; skip what is missing.
    if (hasEncoder("libx265")) {
      const hevc = p("hevc.mkv");
      const c = await call("convert", { input: src, encode: { codec: "hevc", container: "mkv", crf: 30 }, output: hevc });
      expect(c.encode).toMatch(/^hevc via libx265/);
      const codec = await runCapture(FFPROBE, ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name", "-of", "csv=p=0", hevc]);
      expect(codec.stdout.trim()).toBe("hevc");
    }
    if (hasEncoder("libvpx-vp9") && hasEncoder("libopus")) {
      const webm = p("vp9.webm");
      await call("convert", { input: src, encode: { codec: "vp9" }, output: webm });
      const a = await runCapture(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", webm]);
      expect(a.stdout.trim().split(/\s+/)).toEqual(["vp9", "opus"]);
    } else {
      await expect(call("convert", { input: src, encode: { codec: "vp9" } })).rejects.toThrow(/no libvpx-vp9 encoder/);
    }
  });

  it("preview renders small and fast, and frames shows the edit boundaries (#430)", async () => {
    const res = await client.callTool({
      name: "pipeline",
      arguments: { input: src, preview: "frames", steps: [{ op: "freeze", at: 2, duration: 1 }, { op: "fade", at: 4, duration: 0.5 }, { op: "export_gif" }] },
    });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; text?: string }>;
    const r = JSON.parse(content.find((c) => c.type === "text")!.text!) as Record<string, unknown>;
    expect(r.preview).toBe(true);
    expect(String(r.warnings)).toMatch(/leaves out export_gif/);
    expect(r.marks).toEqual([{ t: 2, label: "step 1 freeze" }, { t: 4, label: "step 2 fade dip" }]);
    expect(r.frameTimes).toEqual([2, 4]);
    expect(content.some((c) => c.type === "image")).toBe(true);
    expect(String(r.outputPath)).toMatch(/preview-/);
    expect(typeof r.renderSec).toBe("number");
    const s = await streams(String(r.outputPath));
    expect(s.video).toBeCloseTo(7, 0);
    const ranged = await call("pipeline", { input: src, preview: true, previewRange: { start: 1, end: 3 }, steps: [{ op: "fade", in: 0.5 }] });
    expect((await streams(String(ranged.outputPath))).video).toBeCloseTo(2, 0);
  });

  it("preview frames with a non-.mp4 output keeps the preview video beside its sheet (#454)", async () => {
    const look = p("look454.mov");
    const steps = [{ op: "speed", factor: 2 }];
    const r = await call("pipeline", { input: src, preview: "frames", steps, output: look });
    expect(r.outputPath).toBe(look);
    expect(r.sheetPath).toBe(p("look454.sheet.png"));
    expect((await streams(look)).video).toBeGreaterThan(1);
    expect(existsSync(p("look454.sheet.png"))).toBe(true);
    // The sheet is an output too: an existing one is only replaced with overwrite.
    await expect(call("pipeline", { input: src, preview: "frames", steps, output: p("look454.mkv") })).rejects.toThrow(/already exists: .*look454\.sheet\.png/);
    await call("pipeline", { input: src, preview: "frames", steps, output: p("look454.mkv"), overwrite: true });
  });

  it("thumbnail picks a detailed frame over black ones and draws the title (#429)", async () => {
    const mixed = p("blackends.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=3", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=3",
      "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", mixed,
    ]);
    const res = await client.callTool({ name: "contact_sheet", arguments: { input: mixed, thumbnail: { title: "Hello", subtitle: "world", style: "clean" } } });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; text?: string }>;
    const r = JSON.parse(content.find((c) => c.type === "text")!.text!) as { outputPath: string; at: number; picked: string; size: string };
    expect(r.picked).toBe("auto");
    expect(r.at).toBeGreaterThan(3);
    expect(r.at).toBeLessThan(5);
    expect(r.size).toBe("1280x720");
    expect(content.some((c) => c.type === "image")).toBe(true);
    const dims = await runCapture(FFPROBE, ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", r.outputPath]);
    expect(dims.stdout.trim()).toBe("1280,720");
  });

  it("audio add and replace are laid over silence when the source has no audio (#456)", async () => {
    const silent = p("silent456.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", silent]);
    const voice = p("voice456.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", voice]);
    const added = await call("pipeline", { input: silent, steps: [{ op: "audio", normalize: -16, add: [{ file: voice, at: 1 }] }] });
    expect(String(added.steps)).toMatch(/normalize skipped.*add 1 file\(s\).*over silence/);
    const a = await streams(String(added.outputPath));
    expect(a.video).toBeCloseTo(4, 0);
    expect(a.audio).toBeCloseTo(4, 0);
    // The tone is there from 1 s to 3 s, and it is silent before.
    const level = async (file: string, from: number) => {
      const r = await runCapture(FFMPEG, ["-v", "info", "-ss", String(from), "-t", "0.8", "-i", file, "-af", "volumedetect", "-vn", "-f", "null", "-"]);
      return Number(/mean_volume: (-?[\d.]+|-inf)/.exec(r.stderr)?.[1]?.replace("-inf", "-200"));
    };
    expect(await level(String(added.outputPath), 0)).toBeLessThan(-60);
    expect(await level(String(added.outputPath), 1.5)).toBeGreaterThan(-40);
    // Later steps re-time the laid-in audio with the picture.
    const faster = await call("pipeline", { input: silent, steps: [{ op: "audio", replace: { file: voice } }, { op: "speed", factor: 2 }] });
    const f = await streams(String(faster.outputPath));
    expect(f.video).toBeCloseTo(2, 0);
    expect(f.audio).toBeCloseTo(2, 0);
  });

  it("fade out ends on the picture's end when the audio runs longer (#487)", async () => {
    const longAudio = p("longaudio487.mp4"); // 3 s of white, 5 s of tone
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=5:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", longAudio,
    ]);
    const s0 = await streams(longAudio);
    expect(s0.audio! - s0.video).toBeGreaterThan(1.5);
    const out = p("longaudio487-fade.mp4");
    await call("pipeline", { input: longAudio, output: out, steps: [{ op: "fade", out: 1 }] });
    // The picture's last frames are faded, not cut off at full white.
    expect(mean(await frame(out, 2.95))).toBeLessThan(40);
    expect(mean(await frame(out, 1))).toBeGreaterThan(200);
  });

  it("warns when the edit spec cannot be saved beside the output (#487)", async () => {
    const out = p("spec487.mp4");
    // A folder where the spec would go makes the save fail.
    mkdirSync(editSpecPath(out));
    const res = await call("pipeline", { input: src, output: out, steps: [{ op: "trim", start: 0, end: 1 }] });
    expect(res.editSpecPath).toBeUndefined();
    expect((res.warnings as string[]).join("\n")).toMatch(/The edit spec was not saved beside the output: /);
  });

  it("convert turns an odd-sized GIF into mp4, by format and by encode (#455)", async () => {
    const gif = p("odd455.gif");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=322x182:r=10:d=1", "-vf", "crop=321:181:0:0:exact=1", gif]);
    const size = async (file: string) => (await runCapture(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file])).stdout.trim();
    expect(await size(gif)).toBe("321,181");
    const byFormat = p("odd455-format.mp4");
    await call("convert", { input: gif, format: "mp4", output: byFormat });
    expect(await size(byFormat)).toBe("320,180");
    const byEncode = p("odd455-encode.mp4");
    await call("convert", { input: gif, encode: { codec: "h264", crf: 30 }, output: byEncode });
    expect(await size(byEncode)).toBe("320,180");
  });

  it("thumbnail's over-2-MB JPEG fallback keeps the result and does not replace an existing file (#448)", async () => {
    const src = p("thumb448.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", src]);
    const thumb = async (output: string) => {
      const res = await client.callTool({ name: "contact_sheet", arguments: { input: src, thumbnail: { at: 0.5 }, output } });
      return { isError: !!res.isError, text: (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")!.text! };
    };
    // A 1280x720 BMP is about 2.7 MB: the fallback writes thumb448.jpg and that file is there.
    const made = await thumb(p("thumb448.bmp"));
    expect(made.isError).toBe(false);
    const { outputPath } = JSON.parse(made.text) as { outputPath: string };
    expect(outputPath).toBe(p("thumb448.jpg"));
    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(p("thumb448.bmp"))).toBe(false);
    // A .jpg already beside the requested name is not replaced without overwrite.
    writeFileSync(p("keep448.jpg"), "mine");
    const refused = await thumb(p("keep448.bmp"));
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/already exists/);
    expect(readFileSync(p("keep448.jpg"), "utf8")).toBe("mine");
  });

  it("tracked redaction follows a moving secret, in the tool and the pipeline (#427)", async () => {
    // A 40x24 patterned patch moving right at 60 px/s over static bars.
    const moving = p("moving.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "smptebars=s=320x240:r=30:d=3", "-f", "lavfi", "-i", "testsrc=s=40x24:r=30:d=3",
      "-filter_complex", "[0][1]overlay=x='10+60*t':y=100", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", moving,
    ]);
    const out = p("tracked.mp4");
    const r = await call("redact_region", { input: moving, output: out, regions: [{ x: 10, y: 100, width: 40, height: 24, track: "motion" }] });
    expect(r.tracked).toBe(1);
    const dark = async (f: string, t: number, x: number) => {
      const b = await runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", f, "-frames:v", "1", "-vf", `crop=20:12:${x}:106,format=gray`, "-f", "rawvideo", "-"]);
      return mean(b);
    };
    // At 2 s the patch is at x = 130: covered there, and not left behind at the start.
    expect(await dark(out, 2, 140)).toBeLessThan(20);
    expect(await dark(out, 2, 20)).toBeGreaterThan(40);
    const piped = p("tracked-pipe.mp4");
    await call("pipeline", { input: moving, output: piped, steps: [{ op: "scale", width: 160 }, { op: "redact", regions: [{ x: 5, y: 50, width: 20, height: 12, track: "motion" }] }] });
    const b = await runFfmpegBuffer(["-v", "error", "-ss", "2", "-i", piped, "-frames:v", "1", "-vf", "crop=10:6:70:53,format=gray", "-f", "rawvideo", "-"]);
    expect(mean(b)).toBeLessThan(20);
  });

  it("timeline renders clips, a still, transitions, per-clip steps, overlays and audio in one go (#417)", async () => {
    const a = p("tl-a.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", a,
    ]);
    writeMarkers(a, [{ t: 1, label: "In A" }]);
    const b = p("tl-b.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", b]);
    const still = p("tl-still.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=green:s=200x200", "-frames:v", "1", still]);
    const music = p("tl-music.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=f=220:d=20:r=48000", music]);
    const logo = p("tl-logo.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=white:s=40x40", "-frames:v", "1", logo]);
    const out = p("timeline.mp4");
    const r = await call("timeline", {
      output: out,
      clips: [
        { file: a, in: 0.5, out: 3.5 },
        { file: b, in: 1, out: 4, transition: { type: "dissolve", duration: 0.5 }, steps: [{ op: "color", preset: "bw" }] },
        { file: still, duration: 2 },
      ],
      overlays: [{ file: logo, x: 10, y: 10 }],
      audio: [{ file: music, at: 0, gain: -6, duck: true }],
    });
    // 3 + 3 - 0.5 + 2 = 7.5 s at the first clip's size.
    expect(r.durationSec).toBe(7.5);
    expect([r.width, r.height]).toEqual([320, 180]);
    expect((r.clips as Array<{ start: number }>).map((c) => c.start)).toEqual([0, 2.5, 5.5]);
    const s = await streams(out);
    expect(s.video).toBeCloseTo(7.5, 0);
    expect(Math.abs((s.audio ?? 0) - s.video)).toBeLessThan(0.2);
    const at = async (t: number, x: number, y: number) => {
      const buf = await runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", out, "-frames:v", "1", "-vf", `crop=2:2:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"]);
      return [buf[0]!, buf[1]!, buf[2]!];
    };
    expect((await at(1, 160, 90))[0]).toBeGreaterThan(180); // red clip
    const [gr, , gb] = await at(4, 160, 90); // the blue clip made black and white by its steps
    expect(Math.abs(gr! - gb!)).toBeLessThan(15);
    expect((await at(6.5, 160, 90))[1]).toBeGreaterThan(100); // the green still
    expect((await at(6.5, 20, 20))[0]).toBeGreaterThan(200); // the logo overlay
    // The marker at 1 s in clip A (which starts at 0.5) lands at 0.5 s.
    expect(readMarkers(out)).toEqual([{ t: 0.5, label: "In A" }]);
    // Re-render from the saved spec, changing only the quality.
    const again = await call("timeline", { fromSpec: String(r.timelineSpecPath), quality: "draft", output: p("timeline2.mp4"), dryRun: true });
    expect(again.durationSec).toBe(7.5);
  });

  it("timeline runs steps such as text on a still image clip (#438)", async () => {
    const card = p("tl-card.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=0x202060:s=321x181", "-frames:v", "1", card]); // odd size on purpose
    const vid = p("tl-after.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=30:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", vid]);
    const out = p("timeline-card.mp4");
    const r = await call("timeline", {
      output: out,
      clips: [
        { file: card, duration: 2, steps: [{ op: "text", items: [{ text: "v1", preset: "plain", x: 120, y: 60, size: 60 }] }] },
        { file: vid },
      ],
    });
    expect(r.durationSec).toBeCloseTo(4, 1);
    // The card's middle has white text on dark blue.
    const mid = await runFfmpegBuffer(["-v", "error", "-ss", "1", "-i", out, "-frames:v", "1", "-vf", "crop=120:80:100:50,format=gray", "-f", "rawvideo", "-"]);
    expect(mid.filter((v) => v > 200).length).toBeGreaterThan(100);
    await expect(call("timeline", { output: p("x.mp4"), clips: [{ file: card, steps: [{ op: "speed", factor: 2 }] }] })).rejects.toThrow(
      /speed does not apply to a still image/,
    );
  });

  // A system font that is not Inter, to tell the two apart (#439).
  const otherFont = ["C:\\Windows\\Fonts\\bahnschrift.ttf", "C:\\Windows\\Fonts\\arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((f) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });
  it.skipIf(!otherFont)("a text step's fontFile draws its items in that font (#439)", async () => {
    const gray = p("gray-font.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=640x360:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", gray]);
    const items = [{ text: "Wide Mountain 1234", preset: "plain", x: 40, y: 140, size: 60 }];
    const inter = p("font-inter.mp4");
    const custom = p("font-custom.mp4");
    await call("pipeline", { input: gray, output: inter, steps: [{ op: "text", items }] });
    await call("pipeline", { input: gray, output: custom, steps: [{ op: "text", fontFile: otherFont, items }] });
    // The text line, at full resolution.
    const line = (f: string) => runFfmpegBuffer(["-v", "error", "-ss", "0.5", "-i", f, "-frames:v", "1", "-vf", "crop=560:90:30:120,format=gray", "-f", "rawvideo", "-"]);
    const a = await line(inter);
    const b = await line(custom);
    expect(a.filter((v) => v > 220).length).toBeGreaterThan(1000); // the text was drawn
    expect(b.filter((v) => v > 220).length).toBeGreaterThan(1000);
    expect(meanDiff(a, b)).toBeGreaterThan(5); // in a different face
  });

  it("text items and richer title cards render (#423)", async () => {
    const gray = p("gray4.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=640x360:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", gray]);
    const out = p("text.mp4");
    const r = await call("pipeline", {
      input: gray,
      output: out,
      steps: [
        { op: "text", items: [{ text: "Ada Lovelace", subtitle: "Engineer", preset: "lower_third", from: 0.5, to: 3.5 }, { text: "LIVE", preset: "badge" }] },
        { op: "title_card", text: "The end", subtitle: "thanks for watching", at: "outro", duration: 1, bg: "#101020", bgTo: "#2040a0", animation: "fade" },
      ],
    });
    expect(r.durationSec).toBeCloseTo(5, 0);
    const region = async (t: number, crop: string) =>
      runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", out, "-frames:v", "1", "-vf", `crop=${crop},format=rgb24`, "-f", "rawvideo", "-"]);
    // The lower third's blue box sits bottom left once it has slid in.
    const lt = await region(2, "200:40:40:300");
    let blue = 0;
    for (let i = 0; i < lt.length; i += 3) if (lt[i + 2]! > lt[i]! + 60) blue++;
    expect(blue).toBeGreaterThan(200);
    // The outro card has a gradient: darker at the top than the bottom.
    // Frame 138 (4.6 s at 30 fps) by index, not by a timestamp seek (#514).
    const [card138] = await framesByIndex(out, 138, 138, 640, 360, "rgb24");
    expect(card138, "no frame 138").toBeDefined();
    const rows = (y: number, n: number) => card138!.subarray(y * 640 * 3, (y + n) * 640 * 3);
    const top = rows(0, 20);
    const bottom = rows(340, 20);
    // Blue rises most down this gradient; older apt ffmpeg renders it softer, so the margin is small.
    const blueMean = (buf: Buffer) => {
      let sum = 0;
      for (let i = 2; i < buf.length; i += 3) sum += buf[i]!;
      return sum / (buf.length / 3);
    };
    expect(blueMean(bottom)).toBeGreaterThan(blueMean(top) + 4);
    // The line runs the full height, so halfway down (left of the text) is about
    // halfway between the two blues (0x20 and 0xa0), on every render (#553).
    const mid = Buffer.concat(Array.from({ length: 20 }, (_, i) => card138!.subarray(((170 + i) * 640) * 3, ((170 + i) * 640 + 40) * 3)));
    expect(blueMean(mid)).toBeGreaterThan(70);
    expect(blueMean(mid)).toBeLessThan(125);
    // The title_card tool with an image background and a typewriter subtitle.
    const bg = p("bg.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=200x100", "-frames:v", "1", bg]);
    const card = p("card.mp4");
    await call("title_card", { text: "Hello", subtitle: "world", animation: "typewriter", bgImage: bg, width: 320, height: 180, duration: 2, output: card });
    const c = await runFfmpegBuffer(["-v", "error", "-ss", "1.5", "-i", card, "-frames:v", "1", "-vf", "crop=4:4:2:2,format=rgb24", "-f", "rawvideo", "-"]);
    expect(c[0]!).toBeGreaterThan(180);
    expect(c[1]!).toBeLessThan(80);
  });

  it("puts a QR code on a title card that decodes from a frame, on any background (#434)", async () => {
    const url = "https://example.com/docs/getting-started?ref=video";
    /** The QR text read from the frame at `t` of a w x h video. */
    const scan = async (f: string, t: number, w: number, h: number) =>
      decodeQr(await runFfmpegBuffer(["-v", "error", "-ss", String(t), "-i", f, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "-"]), w, h);
    // A busy photo-like background: noise in every channel.
    const busy = p("busy.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=640x360", "-vf", "noise=alls=60:allf=u", "-frames:v", "1", busy]);

    const cases: Array<{ name: string; args: Record<string, unknown>; plate: boolean }> = [
      { name: "solid-dark", args: {}, plate: true },
      { name: "solid-light", args: { bg: "#f5f0e1", fontColor: "black" }, plate: false },
      { name: "gradient-dark", args: { bg: "#101020", bgTo: "#2040a0" }, plate: true },
      { name: "gradient-light", args: { bg: "#ffffff", bgTo: "#ffe08a", fontColor: "black", position: "top-left" }, plate: false },
      { name: "image", args: { bgImage: busy, subtitle: "scan for the docs", animation: "fade", position: "bottom" }, plate: true },
    ];
    for (const c of cases) {
      const { position, ...card } = c.args;
      const out = p(`qr-${c.name}.mp4`);
      const r = await call("title_card", { text: "Thanks", width: 640, height: 360, duration: 2, ...card, qr: { text: url, ...(position !== undefined && { position }) }, output: out });
      expect(r.qr, c.name).toMatchObject({ plate: c.plate, version: 4, modules: 33 });
      // Held for the whole card: early and late frames both decode.
      expect(await scan(out, 0.2, 640, 360), c.name).toBe(url);
      expect(await scan(out, 1.8, 640, 360), c.name).toBe(url);
    }

    // The pipeline's end card: the QR is on the outro, not on the footage.
    const out = p("qr-outro.mp4");
    const r = await call("pipeline", {
      input: src,
      output: out,
      steps: [{ op: "trim", start: 0, end: 2 }, { op: "title_card", text: "Docs", at: "outro", duration: 2, bg: "#101020", bgTo: "#2040a0", qr: { text: url, position: "bottom-left" } }],
    });
    expect(r.steps).toEqual(["trim 0-2s: input seek", "title_card outro, 2s, QR code 123 px on a white plate"]);
    expect((await streams(out)).video).toBeCloseTo(4, 0);
    expect(await scan(out, 3, 320, 240)).toBe(url);
    expect(await scan(out, 1, 320, 240)).toBeNull();
    // Nothing of the QR is left in the temp folder.
    expect(readdirSync(tmpdir()).filter((f) => /^screencast-.*\.png$/.test(f) && statSync(join(tmpdir(), f)).mtimeMs > Date.now() - 60_000)).toEqual([]);
  });
});
