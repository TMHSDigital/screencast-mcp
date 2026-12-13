/**
 * The shared encode settings for every edit builder (#312, #360): the
 * libx264 quality presets, the house AAC bitrate, faststart, and encodeTail,
 * which strings them together. Hardware encoders are in gpu.ts. Pure.
 */
import { ScreencastError } from "./errors.js";

/** The encoder presets, in the order tools list them. */
export const QUALITIES = ["draft", "standard", "high"] as const;
export type Quality = (typeof QUALITIES)[number];

export const QUALITY_PRESETS: Record<Quality, { preset: string; crf: number }> =
  {
    draft: { preset: "ultrafast", crf: 28 },
    standard: { preset: "veryfast", crf: 23 },
    high: { preset: "medium", crf: 18 },
  };

/** Encoder args for a quality preset (libx264, web-safe pixel format). */
export function resolveQuality(quality: Quality): string[] {
  const q = QUALITY_PRESETS[quality];
  if (!q) throw new ScreencastError(`Unknown quality preset "${quality}".`);
  return ["-c:v", "libx264", "-preset", q.preset, "-crf", String(q.crf),
    "-pix_fmt", "yuv420p"];
}

/** Crops a frame to even dimensions, dropping at most the last column and
 * row: 4:2:0 encoders refuse an odd width or height (#615). A no-op on an
 * even frame. */
export const EVEN_CROP = "crop=trunc(iw/2)*2:trunc(ih/2)*2";

/** `args` with the video cropped to even dimensions when it encodes to
 * yuv420p (#615): appended to its -vf / -filter:v chain, added as one, or,
 * in a filter graph whose only mapped label is the video, appended to the
 * chain that ends in that label. A stream copy, a run with no yuv420p output
 * and a graph that maps several labels are returned unchanged. Pure. */
export function evenVideoArgs(args: readonly string[]): string[] {
  const out = [...args];
  const pix = out.findIndex((a, i) => a === "-pix_fmt" && out[i + 1] === "yuv420p");
  if (pix < 0 || out.includes("-vn")) return out;
  if (out.some((a, i) => (a === "-c:v" || a === "-vcodec" || a === "-codec:v") && out[i + 1] === "copy")) return out;
  const fc = out.indexOf("-filter_complex");
  if (fc >= 0) {
    const maps = out.flatMap((a, i) => (a === "-map" && out[i + 1] !== undefined ? [out[i + 1]!] : []));
    const labels = maps.filter((m) => m.startsWith("["));
    // One graph output and no video mapped straight from an input: it is the video.
    if (labels.length !== 1 || maps.some((m) => /^\d+:v/.test(m)) || out[fc + 1] === undefined) return out;
    const label = labels[0]!;
    const chains = out[fc + 1]!.split(";");
    const at = chains.findIndex((c) => c.endsWith(label));
    if (at < 0 || chains[at]!.endsWith(`${EVEN_CROP}${label}`)) return out;
    chains[at] = `${chains[at]!.slice(0, -label.length)},${EVEN_CROP}${label}`;
    out[fc + 1] = chains.join(";");
    return out;
  }
  const vf = out.findIndex((a) => a === "-vf" || a === "-filter:v");
  if (vf >= 0 && out[vf + 1] !== undefined) {
    if (!out[vf + 1]!.endsWith(EVEN_CROP)) out[vf + 1] = `${out[vf + 1]},${EVEN_CROP}`;
    return out;
  }
  const codec = out.findIndex((a) => a === "-c:v" || a === "-vcodec" || a === "-codec:v");
  out.splice(codec >= 0 ? codec : pix, 0, "-vf", EVEN_CROP);
  return out;
}

/** Video args for a file the next stage reads once and deletes: a timeline
 * part, the mp4 before an export_gif (#498). Fast, at a low CRF so the
 * generation loss stays below what the final encode adds: on 60 s of
 * 1080p60 this took 16 s where "high" (medium, CRF 18) took 37 s, and the
 * final output matched the source as closely (SSIM 0.987 either way). */
export const INTERMEDIATE_VIDEO: readonly string[] = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p"];

/** House AAC bitrate for re-encoded audio (#312): what an edit that has to
 * re-encode a video's sound writes. */
export const AAC_BITRATE = "160k";

/** The bitrate of the tools whose result is the audio itself: extract_audio's
 * AAC, music_bed, narrate, and the audio-only outputs of normalize_audio and
 * denoise. Higher than the house rate on purpose (#501). */
export const AUDIO_TOOL_BITRATE = "192k";

/** The sample rate audio is brought to wherever tracks are mixed, joined or
 * generated, so every part of a graph agrees. */
export const DEFAULT_AUDIO_RATE = 48000;

/** AAC audio at `bitrate`; null leaves the bitrate to ffmpeg's default. */
export function aacArgs(bitrate: string | null = AAC_BITRATE): string[] {
  return ["-c:a", "aac", ...(bitrate ? ["-b:a", bitrate] : [])];
}

/** Moves the MP4 index to the front so the file plays while it downloads. */
export const FASTSTART: readonly string[] = ["-movflags", "+faststart"];

/** The encode tail shared by the edit builders (#312): video from a quality
 * preset (or explicit codec args), then audio, then optionally faststart.
 * Audio "aac" re-encodes (bitrate as for aacArgs), "copy" stream-copies,
 * "none" drops it (-an), and "omit" adds nothing. Pure. */
export function encodeTail(opts: {
  quality?: Quality;
  video?: readonly string[];
  audio: "aac" | "copy" | "none" | "omit";
  bitrate?: string | null;
  faststart?: boolean;
}): string[] {
  const audio = {
    aac: () => aacArgs(opts.bitrate),
    copy: () => ["-c:a", "copy"],
    none: () => ["-an"],
    omit: () => [],
  }[opts.audio]();
  return [
    ...(opts.video ?? resolveQuality(opts.quality ?? "standard")),
    ...audio,
    ...(opts.faststart ? FASTSTART : []),
  ];
}

/** For an edit that changes the clock and does not re-time chapters: write
 * none. ffmpeg would otherwise copy the source's chapters as they are, at
 * times that no longer match, some past the end of the file (#453). */
export const DROP_CHAPTERS: readonly string[] = ["-map_chapters", "-1"];
