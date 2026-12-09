/**
 * Frame sampling for the watch tools: by frame rate, at timestamps, and at
 * scene changes. Pure argument builders and parsers (#501: split from
 * media.ts).
 */
import { ScreencastError } from "./errors.js";
import { stillOutput } from "./paths.js";
import { validatePositive } from "./validate.js";

/** Default and ceiling for how many frames one sample_frames call may write. */
export const DEFAULT_MAX_FRAMES = 100;
export const MAX_FRAMES_CEILING = 1000;

export interface FpsPlan {
  /** The rate actually used; lower than requested when clamped. */
  fps: number;
  /** Frames the requested rate would have written, or null when the duration is unknown. */
  requestedFrames: number | null;
  clamped: boolean;
}

/** Fit a requested sampling rate under a frame cap (#80). When duration * fps
 * would exceed maxFrames, lower the rate so the frames still span the whole
 * video instead of stopping partway. An unknown duration leaves the rate as
 * asked; the -frames:v backstop in buildSampleByFpsArgs still applies. */
export function planFpsSampling(
  durationSec: number | null,
  fps: number,
  maxFrames: number,
): FpsPlan {
  validatePositive(fps, "fps");
  if (durationSec === null || !(durationSec > 0)) {
    return { fps, requestedFrames: null, clamped: false };
  }
  const requested = Math.ceil(durationSec * fps);
  if (requested <= maxFrames) return { fps, requestedFrames: requested, clamped: false };
  // Round down to 4 decimals so the clamped rate never overshoots the cap.
  const clampedFps = Math.max(1e-4, Math.floor((maxFrames / durationSec) * 10_000) / 10_000);
  return { fps: clampedFps, requestedFrames: requested, clamped: true };
}

/** The file prefix for an fps-mode frame sequence in `dir`. The plain
 * "frame_" names are used unless the folder already holds a "frame_NNNNN.png"
 * from an earlier run, which ffmpeg would overwrite; then the run gets its own
 * "frame_<unique>_" prefix so both runs keep their frames (#283). */
export function pickFramePrefix(existing: Iterable<string>, unique: string): string {
  for (const f of existing) if (/^frame_\d+\.png$/i.test(f)) return `frame_${unique}_`;
  return "frame_";
}

/** Sample frames at a fixed rate: ffmpeg -i in -vf fps=N -frames:v MAX
 * outdir/frame_%05d.png. -frames:v is a hard backstop on the frame count. */
export function buildSampleByFpsArgs(
  input: string,
  fps: number,
  outputPattern: string,
  maxFrames: number = DEFAULT_MAX_FRAMES,
  dedupe = false,
  range?: { start: number; duration?: number },
): string[] {
  validatePositive(fps, "fps");
  // dedupe (#114): mpdecimate drops frames nearly identical to the previous
  // kept one, and -fps_mode vfr stops the muxer re-inserting them.
  // round=up (#512): output frame i is the source frame at i / fps; the
  // default rounding kept the last frame before each step's midpoint.
  const vf = dedupe ? `fps=${fps}:round=up,mpdecimate` : `fps=${fps}:round=up`;
  // range (#198): an input seek, so frame i is at range.start + i / fps, the
  // same clock as a clip cut with a leading pipeline trim.
  const seek = range
    ? ["-ss", String(range.start), ...(range.duration !== undefined ? ["-t", String(range.duration)] : [])]
    : [];
  return [
    "-y", ...seek, "-i", input, "-vf", vf,
    ...(dedupe ? ["-fps_mode", "vfr"] : []),
    "-frames:v", String(maxFrames), outputPattern,
  ];
}

/** Default scene-change threshold for UI content (#114). Screen recordings
 * change in small regions, so this is lower than the 0.3-0.4 usual for film. */
export const DEFAULT_SCENE_THRESHOLD = 0.1;

/** Scan a video for scene changes: a cheap pass on a 320 px-wide copy that
 * prints each frame whose scene score exceeds `threshold` (pts_time + score)
 * to stdout. Frames are then grabbed at full size at those timestamps. */
export function buildSceneScanArgs(
  input: string,
  threshold: number = DEFAULT_SCENE_THRESHOLD,
  range?: { start: number; duration: number },
): string[] {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) {
    throw new ScreencastError("sceneThreshold must be between 0 and 1 (exclusive).");
  }
  // range (#399): an input seek, so scene times are relative to range.start.
  const seek = range ? ["-ss", String(range.start), "-t", String(range.duration)] : [];
  return [
    "-v", "error", ...seek, "-i", input, "-an",
    "-vf", `scale=320:-2,select='gt(scene\\,${threshold})',metadata=print:file=-`,
    "-f", "null", "-",
  ];
}

export interface SceneChange {
  timeSec: number;
  score: number;
}

/** Parse `metadata=print` output into (time, score) pairs. Pure. */
export function parseSceneScan(stdout: string): SceneChange[] {
  const out: SceneChange[] = [];
  let time: number | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.match(/pts_time:\s*(-?[\d.]+)/);
    if (t) {
      time = Number(t[1]);
      continue;
    }
    const s = line.match(/lavfi\.scene_score=([\d.]+)/);
    if (s && time !== null) {
      out.push({ timeSec: time, score: Number(s[1]) });
      time = null;
    }
  }
  return out;
}

/** Choose which frames to keep: always the opening frame (t=0), then the
 * strongest scene changes up to maxFrames total, returned in time order.
 * Pure. */
export function pickSceneFrames(changes: SceneChange[], maxFrames: number): number[] {
  const strongest = [...changes]
    .filter((c) => c.timeSec > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, maxFrames - 1))
    .map((c) => c.timeSec);
  return [0, ...strongest].sort((a, b) => a - b);
}

/** Build one ffmpeg invocation per timestamp (accurate single-frame seek). */
export function buildSampleAtTimestampArgs(
  input: string,
  timestampSec: number,
  output: string,
): string[] {
  if (!Number.isFinite(timestampSec) || timestampSec < 0) {
    throw new ScreencastError("timestamp must be a non-negative number.");
  }
  return ["-y", "-ss", String(timestampSec), "-i", input, "-frames:v", "1", ...stillOutput(output)];
}
