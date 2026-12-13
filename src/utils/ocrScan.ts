/**
 * OCR over video frames (#204, #198): sample a clip every N seconds, read each
 * frame with the Windows OCR engine, and turn the matches into timed redaction
 * windows. Shared by find_text (scanEverySec) and bug_report, so the secret
 * scan behind both is the same code.
 *
 * readFrames and scanVideoFrames run ffmpeg and PowerShell; scanMatches is pure.
 */
import { join } from "node:path";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { ScreencastError } from "./errors.js";
import { probeMedia, runFfmpeg } from "./ffmpeg.js";
import { jobTimeoutMs } from "./jobs.js";
import { buildSampleAtTimestampArgs, buildSampleByFpsArgs, planFpsSampling } from "./sampling.js";
import { recognize, mergePasses, findLineMatches, redactionRects, passScales, type OcrLine, type TextMatch } from "./ocr.js";
import type { Rect } from "./diff.js";
import { mapPool } from "./pool.js";

export interface ReadFrame {
  lines: OcrLine[];
  width: number;
  height: number;
}

/** One ffmpeg run that writes every OCR pass of a frame: the frame is split
 * and upscaled once per scale. The PNGs are scratch read straight back by
 * OCR. They are written with the lightest compression: on a 1080p screen
 * frame that is 7 MB for both passes instead of 119 MB uncompressed (#291
 * chose level 0), in the same encode time, and OCR reads them as fast with
 * the same text (#471). Pure. */
export function buildOcrPassArgs(source: string, scales: number[], outputs: string[]): string[] {
  if (scales.length === 0 || scales.length !== outputs.length) {
    throw new ScreencastError("Each OCR pass needs one output.");
  }
  const scale = (s: number) => `scale=iw*${s}:ih*${s}:flags=lanczos`;
  const png = ["-compression_level", "1"];
  if (scales.length === 1) return ["-y", "-v", "error", "-i", source, "-vf", scale(scales[0]!), ...png, outputs[0]!];
  const labels = scales.map((_s, i) => `[s${i}]`);
  const graph = [`[0:v]split=${scales.length}${labels.join("")}`, ...scales.map((s, i) => `${labels[i]}${scale(s)}[o${i}]`)].join(";");
  return [
    "-y", "-v", "error", "-i", source, "-filter_complex", graph,
    ...outputs.flatMap((out, i) => ["-map", `[o${i}]`, ...png, out]),
  ];
}

/** OCR several frames in one PowerShell run: each frame is upscaled for every
 * pass (passScales), and the passes are merged back per frame. `sameSize`
 * probes only the first frame, for frames sampled from one video (#291). */
export async function readFrames(
  sources: string[],
  work: string,
  signal?: AbortSignal,
  opts: { sameSize?: boolean; language?: string } = {},
): Promise<ReadFrame[]> {
  const sizeOf = async (source: string) => {
    const { width, height } = await probeMedia(source);
    if (!width || !height) throw new ScreencastError("Could not read the image size.");
    return { width, height };
  };
  const shared = opts.sameSize && sources[0] ? await sizeOf(sources[0]) : null;
  const sized = await mapPool(sources, async (source) => ({ source, ...(shared ?? (await sizeOf(source))) }));
  // A batch of frames at a time: upscale them, OCR them in one PowerShell run,
  // and delete their pass files before the next batch, so the scratch on
  // disk stays bounded however many frames a scan samples (#471).
  const out: ReadFrame[] = [];
  for (const batch of ocrBatches(sized.length)) {
    const frames = sized.slice(batch.start, batch.end);
    const perFrame = await mapPool(frames, async ({ source, width, height }, i) => {
      const f = batch.start + i;
      const scales = passScales(width, height);
      const outs = scales.map((_s, k) => join(work, `pass${f}-${k}.png`));
      await runFfmpeg(buildOcrPassArgs(source, scales, outs), 60_000, { signal });
      return scales.map((scale, k) => ({ out: outs[k]!, scale, f }));
    });
    const flat = perFrame.flat();
    try {
      const results = await recognize(flat.map((p) => p.out), flat.map((p) => p.scale), opts.language);
      for (const [i, { width, height }] of frames.entries()) {
        const f = batch.start + i;
        out.push({ lines: mergePasses(results.filter((_r, k) => flat[k]!.f === f)), width, height });
      }
    } finally {
      for (const p of flat) rmSync(p.out, { force: true });
    }
  }
  return out;
}

/** Frames OCR'd per PowerShell run (#471): enough to amortize its start,
 * few enough that a batch's pass files stay well under 1 GB even at 4K. */
export const OCR_BATCH_FRAMES = 8;

/** Split `count` frames into OCR batches of at most `size`. Pure. */
export function ocrBatches(count: number, size = OCR_BATCH_FRAMES): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < count; start += size) out.push({ start, end: Math.min(count, start + size) });
  return out;
}

export interface ScannedFrame extends ReadFrame {
  /** Seconds from the start of the scanned range. */
  t: number;
  /** The sampled PNG (inside the caller's work dir). */
  path: string;
}

export interface VideoScan {
  frames: ScannedFrame[];
  /** Seconds between samples, after widening to fit maxFrames. */
  step: number;
  /** Length of the scanned range in seconds. */
  end: number;
  /** True when everySec was widened to fit maxFrames. */
  clamped: boolean;
  /** Extra moments read besides the even grid (#564). */
  extraRead?: number;
}

/** Samples at least this far apart are grabbed with one input seek each
 * instead of an fps filter, which decodes every frame of the video (#391).
 * Recordings carry a keyframe every 2 s, so a seek decodes at most that much. */
export const SEEK_MIN_STEP_SEC = 4;

/** The sample times of a sparse scan: every `step` seconds from 0 while
 * inside `length`, at most `maxFrames`. Pure. */
export function seekTimes(length: number, step: number, maxFrames: number): number[] {
  const times: number[] = [];
  for (let i = 0; i < maxFrames; i++) {
    const t = Math.round(i * step * 1000) / 1000;
    if (i > 0 && t >= length) break;
    times.push(t);
  }
  return times;
}

/** Sample `input` every `everySec` seconds (widened to fit `maxFrames`) into
 * `work`, optionally only `range`, and OCR every sample. Times are relative to
 * the range start. */
export async function scanVideoFrames(
  input: string,
  opts: {
    everySec: number;
    maxFrames: number;
    range?: { start: number; duration: number };
    language?: string;
    /** More times to read (seconds in the range), e.g. scene changes (#564). */
    extraTimes?: readonly number[];
    /** Shift the even grid by this many seconds, to read between an earlier scan's samples. */
    phaseSec?: number;
  },
  work: string,
  signal?: AbortSignal,
): Promise<VideoScan> {
  const scan = await scanEven(input, opts, work, signal);
  const extra = (opts.extraTimes ?? []).filter((t) => t >= 0 && t < scan.end && !scan.frames.some((f) => Math.abs(f.t - t) < 0.5));
  if (extra.length === 0) return scan;
  // Read each extra moment too, so a screen shown between two grid samples
  // is still read once (#564).
  const start = opts.range?.start ?? 0;
  const grabbed = await mapPool(extra, async (t, i) => {
    const path = join(work, `extra_${String(i).padStart(5, "0")}.png`);
    await runFfmpeg(buildSampleAtTimestampArgs(input, start + t, path), 60_000, { signal });
    return { t, path };
  });
  const got = grabbed.filter((g) => existsSync(g.path));
  const read = got.length > 0 ? await readFrames(got.map((g) => g.path), work, signal, { sameSize: true, language: opts.language }) : [];
  const frames = [...scan.frames, ...read.map((frame, i) => ({ ...frame, t: got[i]!.t, path: got[i]!.path }))].sort((a, b) => a.t - b.t);
  return { ...scan, frames, extraRead: read.length };
}

async function scanEven(
  input: string,
  opts: { everySec: number; maxFrames: number; range?: { start: number; duration: number }; language?: string; phaseSec?: number },
  work: string,
  signal?: AbortSignal,
): Promise<VideoScan> {
  const info = await probeMedia(input);
  const full = info.videoDurationSec ?? info.durationSec;
  const length = opts.range ? opts.range.duration : full;
  const plan = planFpsSampling(length, 1 / opts.everySec, opts.maxFrames);
  const step = 1 / plan.fps;
  if (length !== null && length > 0 && step >= SEEK_MIN_STEP_SEC) {
    // Sparse: one input seek per sample, as index_recording grabs keyframes.
    const start = opts.range?.start ?? 0;
    const phase = opts.phaseSec ?? 0;
    const times = seekTimes(length, step, opts.maxFrames).map((t) => t + phase).filter((t) => t < length);
    const grabbed = await mapPool(times, async (t, i) => {
      const path = join(work, `scan_${String(i).padStart(5, "0")}.png`);
      await runFfmpeg(buildSampleAtTimestampArgs(input, start + t, path), 60_000, { signal });
      return { t, path };
    });
    const got = grabbed.filter((g) => existsSync(g.path));
    if (got.length === 0) throw new ScreencastError("Could not read any frames from the video.");
    const read = await readFrames(got.map((g) => g.path), work, signal, { sameSize: true, language: opts.language });
    return {
      frames: read.map((frame, i) => ({ ...frame, t: got[i]!.t, path: got[i]!.path })),
      step,
      end: length,
      clamped: plan.clamped,
    };
  }
  await runFfmpeg(
    buildSampleByFpsArgs(input, plan.fps, join(work, "scan_%05d.png"), opts.maxFrames, false, opts.range),
    jobTimeoutMs(info.durationSec),
    { signal },
  );
  const paths = readdirSync(work).filter((f) => f.startsWith("scan_")).sort().map((f) => join(work, f));
  if (paths.length === 0) throw new ScreencastError("Could not read any frames from the video.");
  const timeAt = (i: number) => Math.round(i * step * 1000) / 1000;
  const end = length ?? timeAt(paths.length - 1) + step;
  const read = await readFrames(paths, work, signal, { sameSize: true, language: opts.language });
  return {
    frames: read.map((frame, i) => ({ ...frame, t: timeAt(i), path: paths[i] ?? "" })),
    step,
    end,
    clamped: plan.clamped,
  };
}

type TimedMatch = TextMatch & { t: number };
export type TimedRect = Rect & { start: number; end: number };

/** The window a hit at `t` must be covered for: from the previous sample to
 * the next, since the text may be on screen for any part of the time between
 * two samples. Pure. */
export function sampleWindow(t: number, step: number, end: number): { start: number; end: number } {
  return {
    start: Math.max(0, Math.round((t - step) * 1000) / 1000),
    end: Math.min(end, Math.round((t + step) * 1000) / 1000),
  };
}

/** Every match of `query` in a scan, with its time, and a padded, timed
 * redaction rectangle per match (or per matching line, with scope "line").
 * Pure. */
export function scanMatches(
  scan: Pick<VideoScan, "frames" | "step" | "end">,
  query: string,
  regex: boolean,
  scope: "match" | "line" = "match",
): { matches: TimedMatch[]; redactRegions: TimedRect[] } {
  const matches: TimedMatch[] = [];
  const redactRegions: TimedRect[] = [];
  for (const frame of scan.frames) {
    const found = findLineMatches(frame.lines, query, regex);
    const hits = found.map((f) => f.match);
    const window = sampleWindow(frame.t, scan.step, scan.end);
    // redactionRects maps boxes one to one. One box per matching line, by
    // the line itself: two lines with the same text each get theirs.
    const boxes = scope === "line" ? [...new Set(found.map((f) => f.line))] : hits;
    for (const hit of hits) matches.push({ t: frame.t, ...hit });
    for (const rect of redactionRects(boxes, frame)) redactRegions.push({ ...rect, ...window });
  }
  return { matches, redactRegions };
}

/** Default and largest frame count for a whole-clip scan (#204). */
export const DEFAULT_SCAN_FRAMES = 30;
export const MAX_SCAN_FRAMES = 120;

/** True when two rectangles overlap by at least half of the smaller one. */
function mostlyOverlap(a: TimedRect, b: TimedRect): boolean {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return false;
  return w * h >= 0.5 * Math.min(a.width * a.height, b.width * b.height);
}

/**
 * Fold the scan's per-sample boxes into fewer, longer ones: a secret that
 * stays on screen gives one box per sample, each overlapping the next in time
 * and place. Boxes that mostly overlap and whose windows touch become their
 * union (covering more, never less). Pure.
 */
export function mergeRedactions(regions: TimedRect[]): TimedRect[] {
  const out: TimedRect[] = [];
  for (const r of [...regions].sort((a, b) => a.start - b.start)) {
    const into = out.find((o) => r.start <= o.end && mostlyOverlap(o, r));
    if (!into) {
      out.push({ ...r });
      continue;
    }
    const x = Math.min(into.x, r.x);
    const y = Math.min(into.y, r.y);
    into.width = Math.max(into.x + into.width, r.x + r.width) - x;
    into.height = Math.max(into.y + into.height, r.y + r.height) - y;
    into.x = x;
    into.y = y;
    into.start = Math.min(into.start, r.start);
    into.end = Math.max(into.end, r.end);
  }
  return out;
}

/** How many frames a whole-clip secret scan reads by default, for the
 * pipeline, bug_report and the CLI alike (#576). */
export const SECRET_SCAN_FRAMES = 60;

/** The boxes to cover for `pattern` in a scan: each matching line, merged
 * across neighbouring samples (#576). Pure. */
export function secretRegions(scan: Pick<VideoScan, "frames" | "step" | "end">, pattern: string): TimedRect[] {
  return mergeRedactions(scanMatches(scan, pattern, true, "line").redactRegions);
}

/** One secret scan for every caller (#576): the density rule, scene-change
 * extras and the line-scoped, merged boxes. */
export async function scanSecrets(
  input: string,
  opts: { pattern: string; range?: { start: number; duration: number }; durationSec: number; maxFrames?: number; extraTimes?: readonly number[]; language?: string },
  work: string,
  signal?: AbortSignal,
): Promise<{ regions: TimedRect[]; step: number; extraRead: number }> {
  const maxFrames = opts.maxFrames ?? SECRET_SCAN_FRAMES;
  const everySec = Math.max(1, Math.ceil((opts.range?.duration ?? opts.durationSec) / maxFrames));
  const scan = await scanVideoFrames(input, { everySec, maxFrames, ...(opts.range && { range: opts.range }), ...(opts.extraTimes && { extraTimes: opts.extraTimes }), language: opts.language }, work, signal);
  return { regions: secretRegions(scan, opts.pattern), step: scan.step, extraRead: scan.extraRead ?? 0 };
}
