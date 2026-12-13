/**
 * The argument builders for the single-edit tools: trim, concat, convert,
 * crop, scale, speed, overlay, compress, audio extraction and clip.
 *
 * All functions here are pure (string in, args/strings out) so the edit
 * surface is unit-tested without ffmpeg present. Probing, frame sampling,
 * container rules and redaction used to live here too; they are in probe.ts,
 * sampling.ts, container.ts and redact.ts (#501).
 */
import { ScreencastError } from "./errors.js";
import { type Quality } from "./targets.js";
import { encodeTail, aacArgs, AUDIO_TOOL_BITRATE, DROP_CHAPTERS } from "./encode.js";
import { requireNonNegativeInt, requirePositiveInt, validateEvenDimension, validatePositive } from "./validate.js";
import { enableExpr } from "./expr.js";
import type { MediaInfo } from "./probe.js";

/** Edit re-encodes default to the same preset as a standard capture. */
const DEFAULT_EDIT_QUALITY: Quality = "standard";

/**
 * The time to seek to for the frame showing at `t` (#550). A seek past the
 * last frame's start writes nothing, so a time inside the video but after
 * it gives the last frame, rounded down to the millisecond (rounding up
 * would miss it again). Times at or past the end are returned as given, for
 * the caller to refuse. Pure.
 */
export function frameAt(t: number, info: Pick<MediaInfo, "videoDurationSec" | "durationSec" | "fps">): number {
  const dur = info.videoDurationSec ?? info.durationSec;
  if (dur === null || t >= dur) return t;
  const last = Math.max(0, Math.floor((dur - 1 / (info.fps && info.fps > 0 ? info.fps : 30)) * 1000) / 1000);
  return Math.min(t, last);
}

/** Where to seek for the frame a scene scan reported at `t` (#608): ffmpeg
 * prints pts_time rounded up, and an accurate seek keeps only frames at or
 * after the seek point, so seeking to `t` itself can skip the changed frame
 * and return the next one (or none, on the last frame). Half a frame earlier
 * lands on the frame itself; frameAt keeps the result on the last frame. */
export function sceneGrabTime(t: number, info: Pick<MediaInfo, "videoDurationSec" | "durationSec" | "fps">): number {
  const half = 0.5 / (info.fps && info.fps > 0 ? info.fps : 30);
  return frameAt(Math.max(0, Math.floor((t - half) * 1000) / 1000), info);
}

/** A look window (#399): `start`/`end` seconds checked against the video's
 * length like a trim (end clamped to it), or null when neither is given. */
export function lookWindow(
  start: number | undefined,
  end: number | undefined,
  lengthSec: number,
): { start: number; end: number; duration: number } | null {
  if (start === undefined && end === undefined) return null;
  if ((start ?? 0) >= lengthSec) throw new ScreencastError(`window starts at ${start}s, but the video is ${Math.round(lengthSec * 1000) / 1000}s long.`);
  try {
    const span = trimSpan({ start: start ?? 0, end: end ?? lengthSec }, lengthSec);
    return { ...span, duration: Math.round((span.end - span.start) * 1000) / 1000 };
  } catch (err) {
    if (err instanceof ScreencastError) throw new ScreencastError(err.message.replace(/^trim /, "window "));
    throw err;
  }
}

/**
 * The one trim rule, shared by the trim tool and the pipeline's trim step
 * (#360): start, and end OR duration; the end after the start; and, when the
 * video's length is known, a start inside it (the end is clamped to it).
 * Returns the span in seconds. Pure.
 */
export function trimSpan(
  opts: { start: number; end?: number; duration?: number },
  lengthSec: number | null = null,
): { start: number; end: number } {
  const { start } = opts;
  if (!Number.isFinite(start) || start < 0) throw new ScreencastError("trim start must be a non-negative number.");
  if (opts.end === undefined && opts.duration === undefined) throw new ScreencastError("trim requires either end or duration.");
  if (opts.end !== undefined && opts.duration !== undefined) throw new ScreencastError("trim takes end OR duration, not both.");
  const end = opts.end ?? start + validatePositive(opts.duration!, "duration");
  if (!(end > start)) throw new ScreencastError("trim end must be after start.");
  if (lengthSec !== null && start >= lengthSec) {
    throw new ScreencastError(`trim starts at ${start}s, but the video is ${Math.round(lengthSec * 1000) / 1000}s long.`);
  }
  return { start, end: lengthSec !== null ? Math.min(end, lengthSec) : end };
}

/** Trim by start + (end | duration). Re-encodes by default so the file holds
 * nothing from before `start`; `exact: false` stream-copies, which is fast but
 * keeps the GOP before `start` in the file, hidden behind an edit list (#203). */
export function buildTrimArgs(
  input: string,
  output: string,
  opts: { start: number; end?: number; duration?: number; exact?: boolean },
  lengthSec: number | null = null,
): string[] {
  const { start, end } = trimSpan(opts, lengthSec);
  // Input-side -ss resets output timestamps to 0, so an output -to would be
  // read as a duration (#75). Emit the real length instead.
  const args = ["-y", "-ss", String(start), "-i", input, "-t", String(Math.round((end - start) * 1000) / 1000)];
  if (opts.exact === false) args.push("-c", "copy", output);
  else args.push(...encodeTail({ quality: DEFAULT_EDIT_QUALITY, audio: "aac", bitrate: null }), output);
  return args;
}

/** The concat-demuxer list for a set of files, single quotes escaped. The one
 * implementation for concat, replay joins and pause segments (#313). Pure. */
export function concatListContent(files: string[]): string {
  return files.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n") + "\n";
}

/** The concat tool's list file content: at least two inputs. */
export function buildConcatListContent(inputs: string[]): string {
  if (inputs.length < 2) {
    throw new ScreencastError("concat requires at least two input files.");
  }
  return concatListContent(inputs);
}

/** Join the files in a concat list by stream copy. `quiet` keeps stderr to
 * errors for callers that capture it (replay and pause joins). Pure. */
export function buildConcatArgs(listFile: string, output: string, opts: { quiet?: boolean } = {}): string[] {
  return ["-y", ...(opts.quiet ? ["-v", "error"] : []), "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", output];
}

/** True when a file holds noticeably more video packets than its duration
 * plays: frames hidden behind an edit list, as a stream-copy trim leaves
 * them (#203). A stream-copy concat would carry them into the join. */
export function hasHiddenFrames(info: MediaInfo): boolean {
  const { videoFrames: n, videoDurationSec: d, fps } = info;
  if (n === null || d === null || fps === null) return false;
  return n > d * fps * 1.05 + 2;
}

/** Why a set of inputs cannot be joined by stream copy, or null when they
 * can: the concat demuxer needs identical codecs, size, pixel format, frame
 * rate and audio layout, and silently writes a broken file otherwise (#206). */
export function concatCopyBlocker(paths: string[], infos: MediaInfo[]): string | null {
  const fields: [keyof MediaInfo, string][] = [
    ["videoCodec", "video codec"],
    ["width", "width"],
    ["height", "height"],
    ["pixFmt", "pixel format"],
    // The copy keeps only the first file's display matrix and aspect (#614).
    ["rotation", "rotation"],
    ["sar", "sample aspect ratio"],
    ["fps", "frame rate"],
    ["audioCodec", "audio codec"],
    ["sampleRate", "audio sample rate"],
    ["channels", "audio channels"],
  ];
  const first = infos[0];
  for (const [i, info] of infos.entries()) {
    if (hasHiddenFrames(info)) return `${paths[i]} holds hidden frames behind an edit list`;
    if (i === 0 || !first) continue;
    for (const [key, label] of fields) {
      if (info[key] !== first[key]) {
        return `${label} differs: ${paths[0]} has ${first[key] ?? "none"}, ${paths[i]} has ${info[key] ?? "none"}`;
      }
    }
  }
  return null;
}

export type ConvertFormat = "mp4" | "gif" | "webm";

/** The scaled frames a converted GIF is built from. */
const gifBase = (opts: { fps?: number; width?: number }) => `fps=${opts.fps ?? 12},scale='min(${opts.width ?? 720},iw)':-1:flags=lanczos`;

/** A converted GIF's first pass: its palette, to a small PNG. Built apart from
 * the encode so ffmpeg does not queue every frame until it is done (#473). */
export function buildConvertPaletteArgs(input: string, palette: string, opts: { fps?: number; width?: number } = {}): string[] {
  return ["-y", "-i", input, "-vf", `${gifBase(opts)},palettegen`, "-update", "1", "-frames:v", "1", palette];
}

/** Build conversion args for mp4 <-> gif/webm. gif maps onto the palette from
 * buildConvertPaletteArgs; webm uses VP9; mp4 uses H.264. */
export function buildConvertArgs(
  input: string,
  output: string,
  format: ConvertFormat,
  opts: { fps?: number; width?: number; palette?: string } = {},
): string[] {
  switch (format) {
    case "gif": {
      if (!opts.palette) throw new ScreencastError("A GIF needs the palette from its first pass.");
      return ["-y", "-i", input, "-i", opts.palette, "-lavfi", `[0:v]${gifBase(opts)}[x];[x][1:v]paletteuse`, output];
    }
    case "webm":
      return [
        "-y", "-i", input,
        // libvpx's default deadline is its slowest; "good" at cpu-used 4 is
        // several times faster for little size cost (#189).
        "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "30",
        "-deadline", "good", "-cpu-used", "4", "-row-mt", "1",
        output,
      ];
    case "mp4":
      return [
        "-y", "-i", input,
        // libx264 4:2:0 refuses an odd width or height, and GIFs often have
        // one (export_gif keeps the aspect with -1) (#455).
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        // Audio takes the mp4 muxer default (AAC).
        ...encodeTail({ quality: "standard", audio: "omit", faststart: true }),
        output,
      ];
    default:
      throw new ScreencastError(`Unsupported convert format "${format}".`);
  }
}

// --- Phase 2 edit surface -------------------------------------------------
//
// Every tool below RE-ENCODES (a filter rewrites pixels, so stream copy is not
// an option). They reuse encodeTail() so the draft/standard/high presets
// are identical to capture. Audio is copied unless a filter forces a re-encode.


interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The crop filter for a rectangle, validated against the frame when known.
 * Shared by crop and pipeline. */
export function cropFilter(rect: CropRect, dims?: { width: number | null; height: number | null }): string {
  const x = requireNonNegativeInt(rect.x, "crop x");
  const y = requireNonNegativeInt(rect.y, "crop y");
  const w = validateEvenDimension(requirePositiveInt(rect.width, "crop width"), "crop width");
  const h = validateEvenDimension(requirePositiveInt(rect.height, "crop height"), "crop height");
  if (dims && dims.width != null && dims.height != null) {
    if (x + w > dims.width || y + h > dims.height) {
      throw new ScreencastError(
        `crop region ${w}x${h}+${x}+${y} falls outside the ` +
          `${dims.width}x${dims.height} frame.`,
      );
    }
  }
  return `crop=${w}:${h}:${x}:${y}`;
}

/** Crop to a pixel rectangle. If frame dims are supplied, a rectangle that
 * runs off the frame is rejected rather than silently clamped by ffmpeg. */
export function buildCropArgs(
  input: string,
  output: string,
  rect: CropRect,
  dims?: { width: number | null; height: number | null },
  quality: Quality = DEFAULT_EDIT_QUALITY,
): string[] {
  return [
    "-y", "-i", input,
    "-vf", cropFilter(rect, dims),
    ...encodeTail({ quality, audio: "copy" }),
    output,
  ];
}

/** Scale to a width and/or height. A missing side uses -2 (keep aspect, even
 * dimension as required by yuv420p). */
export function scaleFilter(opts: { width?: number; height?: number }): string {
  if (opts.width === undefined && opts.height === undefined) {
    throw new ScreencastError("scale requires width or height (or both).");
  }
  if (opts.width !== undefined) {
    validateEvenDimension(requirePositiveInt(opts.width, "scale width"), "scale width");
  }
  if (opts.height !== undefined) {
    validateEvenDimension(requirePositiveInt(opts.height, "scale height"), "scale height");
  }
  return `scale=${opts.width ?? -2}:${opts.height ?? -2}`;
}

/** The frame size scaleFilter produces from a W x H source (-2 keeps aspect
 * and rounds to an even size, as ffmpeg does). */
export function scaledSize(W: number, H: number, opts: { width?: number; height?: number }): { width: number; height: number } {
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  if (opts.width !== undefined && opts.height !== undefined) return { width: opts.width, height: opts.height };
  if (opts.width !== undefined) return { width: opts.width, height: even((H * opts.width) / W) };
  return { width: even((W * opts.height!) / H), height: opts.height! };
}

export function buildScaleArgs(
  input: string,
  output: string,
  opts: { width?: number; height?: number },
  quality: Quality = DEFAULT_EDIT_QUALITY,
): string[] {
  return [
    "-y", "-i", input,
    "-vf", scaleFilter(opts),
    ...encodeTail({ quality, audio: "copy" }),
    output,
  ];
}

/** Decompose a tempo factor into an atempo chain (each atempo is limited to
 * the 0.5 - 2.0 range, so larger changes are multiplied across stages). */
export function atempoChain(factor: number): string {
  let remaining = factor;
  const parts: string[] = [];
  while (remaining > 2.0) {
    parts.push("atempo=2.0");
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    parts.push("atempo=0.5");
    remaining /= 0.5;
  }
  // Six decimals: rounding to three drifted ~0.9 s over 10 minutes at 1/3 (#186).
  parts.push(`atempo=${Number(remaining.toFixed(6))}`);
  return parts.join(",");
}

/** Change playback speed. factor > 1 is faster, < 1 is slower. Video uses
 * setpts; audio is retempo'd when present and dropped otherwise. */
export function buildSpeedArgs(
  input: string,
  output: string,
  factor: number,
  hasAudio: boolean,
  quality: Quality = DEFAULT_EDIT_QUALITY,
  interpolate?: { filter: string } | undefined,
  fps?: number | null,
): string[] {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new ScreencastError("speed factor must be a positive number.");
  }
  // Without a frame-rate step the encoder pads the end by two frames (#626).
  const rate = interpolate ? `,${interpolate.filter}` : fps && fps > 0 ? `,fps=${fps}` : "";
  const args = ["-y", "-i", input, "-filter:v", `setpts=PTS/${factor}${rate}`];
  if (hasAudio) args.push("-filter:a", atempoChain(factor));
  args.push(...encodeTail({ quality, audio: hasAudio ? "aac" : "none", bitrate: null }), ...DROP_CHAPTERS, output);
  return args;
}

interface OverlayOptions {
  x: number;
  y: number;
  start?: number;
  end?: number;
  scale?: { width?: number; height?: number };
  /** The main input's length: the output never runs longer (#188). */
  durationSec?: number | null;
  /** circle: crop the overlay to its centre square and mask a circle (a
   * webcam bubble, #200). */
  shape?: "rect" | "circle";
}

/** Crop to the centre square and make everything outside the inscribed
 * circle transparent, with geq on every pixel of every frame. Only for a
 * picture whose size changes over time; see circleMask. Pure. */
export const CIRCLE_MASK =
  "crop='min(iw,ih)':'min(iw,ih)',format=yuva420p," +
  "geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lte(hypot(X-W/2,Y-H/2),W/2),255,0)'";

/**
 * CIRCLE_MASK for a picture of a fixed size, as chain text: the circle is
 * drawn once, from the first frame, and alphamerge holds it for the rest
 * (#498). The same pixels as CIRCLE_MASK at a fraction of the cost: a 720 px
 * bubble over 60 s of 1080p60 filtered in 4.6 s instead of 18.3 s. `tag`
 * keeps its labels unique in the graph. Pure.
 */
export function circleMask(tag: string): string {
  return (
    `crop='min(iw,ih)':'min(iw,ih)',format=yuva420p,split[${tag}c][${tag}m];` +
    `[${tag}m]trim=end_frame=1,format=gray,geq=lum='if(lte(hypot(X-W/2,Y-H/2),W/2),255,0)'[${tag}a];` +
    `[${tag}c][${tag}a]alphamerge`
  );
}

/** Composite an overlay image or video onto the input at (x, y), optionally
 * scaled and optionally limited to a time window. The overlay's clock is
 * shifted to `start`, so a video plays from its first frame inside the window
 * and holds its last frame if it ends early (#230). The output keeps the main
 * input's audio and length (#188). */
export function buildOverlayArgs(
  input: string,
  overlay: string,
  output: string,
  opts: OverlayOptions,
  quality: Quality = DEFAULT_EDIT_QUALITY,
): string[] {
  const x = requireNonNegativeInt(opts.x, "overlay x");
  const y = requireNonNegativeInt(opts.y, "overlay y");
  const expr = enableExpr(opts.start, opts.end);
  const enable = expr ? `:enable='${expr}'` : "";
  const shift = `setpts=PTS-STARTPTS+${opts.start ?? 0}/TB`;
  let ovl = `[1:v]${shift}`;
  if (opts.scale && (opts.scale.width !== undefined || opts.scale.height !== undefined)) {
    if (opts.scale.width !== undefined) requirePositiveInt(opts.scale.width, "overlay scale width");
    if (opts.scale.height !== undefined) requirePositiveInt(opts.scale.height, "overlay scale height");
    const sw = opts.scale.width ?? -1;
    const sh = opts.scale.height ?? -1;
    ovl += `,scale=${sw}:${sh}`;
  }
  if (opts.shape === "circle") ovl += `,${circleMask("cm")}`;
  const filter = `${ovl}[ovl];[0:v][ovl]overlay=${x}:${y}${enable}[v]`;
  const dur = opts.durationSec;
  return [
    "-y", "-i", input, "-i", overlay,
    "-filter_complex", filter,
    "-map", "[v]", "-map", "0:a?",
    ...encodeTail({ quality, audio: "copy" }),
    // A longer overlay video would otherwise run the output past the main clip.
    ...(dur != null && dur > 0 ? ["-t", String(dur)] : []),
    output,
  ];
}

export type CompressLevel = "light" | "medium" | "heavy";

const COMPRESS_CRF: Record<CompressLevel, number> = {
  light: 23,
  medium: 28,
  heavy: 32,
};

/** Re-encode to a smaller file with a CRF ladder and an optional width cap.
 * The width cap only ever downscales (min of the source width and maxWidth). */
export function buildCompressArgs(
  input: string,
  output: string,
  opts: { level?: CompressLevel; maxWidth?: number } = {},
): string[] {
  const level = opts.level ?? "medium";
  const crf = COMPRESS_CRF[level];
  if (crf === undefined) throw new ScreencastError(`Unknown compress level "${level}".`);
  const args = ["-y", "-i", input];
  if (opts.maxWidth !== undefined) {
    requirePositiveInt(opts.maxWidth, "maxWidth");
    // Always even and never an upscale: libx264 rejects an odd width (#239).
    args.push("-vf", `scale='trunc(min(${opts.maxWidth},iw)/2)*2':-2`);
  }
  args.push(
    // compress trades audio bitrate for size too.
    ...encodeTail({
      video: ["-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-pix_fmt", "yuv420p"],
      audio: "aac",
      bitrate: "128k",
      faststart: true,
    }),
    output,
  );
  return args;
}

export type AudioFormat = "mp3" | "aac" | "wav" | "copy";

const AUDIO_CODEC: Record<AudioFormat, string[]> = {
  mp3: ["-c:a", "libmp3lame", "-q:a", "2"],
  aac: aacArgs(AUDIO_TOOL_BITRATE),
  wav: ["-c:a", "pcm_s16le"],
  copy: ["-c:a", "copy"],
};

/** Container extension that can hold a stream-copied audio codec. m4a (the old
 * blanket choice) rejects opus/vorbis/etc at header-write time, leaving a
 * broken file; Matroska audio (.mka) is the catch-all that accepts nearly any
 * codec. Pure so the mapping is unit-tested. */
export function copyAudioExtension(codec: string | null): string {
  switch (codec) {
    case "aac":
    case "alac":
      return "m4a";
    case "mp3":
      return "mp3";
    case "opus":
    case "vorbis":
      return "ogg";
    case "flac":
      return "flac";
    default:
      if (codec && codec.startsWith("pcm_")) return "wav";
      return "mka";
  }
}

/** Strip video and write the audio track on its own (mp3 / aac / wav / copy). */
export function buildExtractAudioArgs(
  input: string,
  output: string,
  format: AudioFormat,
): string[] {
  const codec = AUDIO_CODEC[format];
  if (!codec) throw new ScreencastError(`Unknown audio format "${format}".`);
  return ["-y", "-i", input, "-vn", ...codec, output];
}

export interface Segment {
  start: number;
  end: number;
}

/** Extract one frame-accurate sub-segment. Like trim's default, clip
 * re-encodes so the cut lands exactly on start/end: an input
 * -ss with a re-encode decodes from the keyframe before and drops what comes
 * before start. -t (a duration) avoids the -to seek ambiguity. Output-side
 * -ss gave the same frames but sometimes never produced one on Windows CI
 * runners, decoding until the job timed out (#281). */
export function buildClipArgs(
  input: string,
  output: string,
  seg: Segment,
  quality: Quality = DEFAULT_EDIT_QUALITY,
): string[] {
  if (!Number.isFinite(seg.start) || seg.start < 0) {
    throw new ScreencastError("clip start must be a non-negative number.");
  }
  if (!Number.isFinite(seg.end) || seg.end <= seg.start) {
    throw new ScreencastError("clip end must be greater than start.");
  }
  return [
    "-y",
    "-ss", String(seg.start),
    "-i", input,
    "-t", String(seg.end - seg.start),
    ...encodeTail({ quality, audio: "aac", bitrate: null }),
    output,
  ];
}
