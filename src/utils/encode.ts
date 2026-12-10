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
