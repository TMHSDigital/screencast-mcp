/**
 * Phase 3 produce / trailer-layer argument builders.
 *
 * These stitch, title, score, and reframe finished pieces. They re-encode (the
 * filters rewrite frames) and, where they combine clips, normalize every input
 * to a common resolution / fps / SAR / audio rate first so heterogeneous
 * sources compose cleanly. All builders are pure (string in, args out) and are
 * unit-tested without ffmpeg present.
 */
import { ScreencastError } from "./errors.js";
import { type Quality } from "./targets.js";
import { encodeTail, FASTSTART } from "./encode.js";
import { escapeFilterPath } from "./fonts.js";
import { subtitlesFilter } from "./captions.js";
import { titleAss, type TextAnimation } from "./textScene.js";
import { placeQr, type QrOptions, type QrPlacement } from "./qr.js";
import {
  validateTransition,
  validateColor,
  validateEvenDimension,
} from "./validate.js";

export const DEFAULT_PRODUCE_WIDTH = 1920;
export const DEFAULT_PRODUCE_HEIGHT = 1080;
export const DEFAULT_PRODUCE_FPS = 30;
export const DEFAULT_AUDIO_RATE = 48000;
export const DEFAULT_TRANSITION_DUR = 1;
const DEFAULT_QUALITY: Quality = "standard";

export interface NormalizeOpts {
  width?: number;
  height?: number;
  fps?: number;
  audioRate?: number;
  quality?: Quality;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Output W/H for a produce builder: explicit values must be even (H.264 +
 * yuv420p rejects odd dimensions); the defaults already are. */
function producedDims(opts: { width?: number; height?: number }): {
  w: number;
  h: number;
} {
  if (opts.width !== undefined) validateEvenDimension(opts.width, "width");
  if (opts.height !== undefined) validateEvenDimension(opts.height, "height");
  return {
    w: opts.width ?? DEFAULT_PRODUCE_WIDTH,
    h: opts.height ?? DEFAULT_PRODUCE_HEIGHT,
  };
}

/** Video normalization chain: fit inside WxH, letterbox, square pixels, fixed
 * fps, web-safe pixel format. Makes any clip compatible with concat / xfade. */
export function videoNormalizeChain(w: number, h: number, fps: number): string {
  return (
    `scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p`
  );
}

/** Audio normalization chain: common sample rate, stereo, float planar. */
export function audioNormalizeChain(rate: number): string {
  return `aresample=${rate},aformat=sample_fmts=fltp:channel_layouts=stereo`;
}

/**
 * Offsets for an xfade chain. Joining clip m (m >= 1) onto the running result,
 * the transition starts at sum(d_0..d_{m-1}) - m*D. Returns one offset per join
 * (length = durations.length - 1).
 */
export function xfadeOffsets(durations: number[], transitionDur: number): number[] {
  const offsets: number[] = [];
  let running = 0;
  // Every clip but the last is followed by a join.
  for (const [k, d] of durations.slice(0, -1).entries()) {
    running += d;
    offsets.push(Math.max(0, round3(running - (k + 1) * transitionDur)));
  }
  return offsets;
}

export interface XfadeOptions extends NormalizeOpts {
  transition?: string;
  duration?: number;
}

/** The length to cut and crossfade a clip on: its video stream, not the
 * container, which is the longest stream (#205). */
export function clipLength(info: { videoDurationSec: number | null; durationSec: number | null }): number | null {
  return info.videoDurationSec ?? info.durationSec;
}

/** Each clip's length, refusing one that cannot be read, as xfade_transition
 * does: counted as 0 s, it made a transition fail with a misleading "clip N
 * (0s) must be longer than the fade" (#489). */
export function requireClipLengths(infos: ReadonlyArray<{ videoDurationSec: number | null; durationSec: number | null }>, paths: readonly string[]): number[] {
  return infos.map((info, i) => {
    const len = clipLength(info);
    if (len === null) throw new ScreencastError(`Could not read duration of ${paths[i]}.`);
    return len;
  });
}

/** Crossfade two clips: assemble_highlights with one xfade join. durations
 * are the clips' video lengths; a clip without audio gets matching silence,
 * so one silent clip no longer drops the other's audio (#188). */
export function buildXfadeArgs(
  inputA: string,
  inputB: string,
  durations: [number, number],
  output: string,
  opts: XfadeOptions = {},
  clipHasAudio: [boolean, boolean] = [false, false],
): string[] {
  const transition = validateTransition(opts.transition ?? "fade");
  const d = opts.duration ?? DEFAULT_TRANSITION_DUR;
  if (!Number.isFinite(d) || d <= 0) {
    throw new ScreencastError("transition duration must be a positive number.");
  }
  if (!Number.isFinite(durations[0]) || durations[0] <= d) {
    throw new ScreencastError(
      `first clip (${durations[0]}s) must be longer than the transition (${d}s).`,
    );
  }
  return buildAssembleArgs([inputA, inputB], durations, output, { ...opts, transition }, clipHasAudio);
}

export interface AssembleOptions extends NormalizeOpts {
  transition?: string;
  duration?: number;
}

/**
 * Stitch N clips into one. transition "cut" uses the concat filter; any other
 * value is an xfade transition name and chains xfade (video) + acrossfade
 * (audio) using the supplied per-clip durations. hasAudio means every input
 * carries audio.
 */
export function buildAssembleArgs(
  inputs: string[],
  durations: number[],
  output: string,
  opts: AssembleOptions = {},
  clipHasAudio: boolean[] = [],
): string[] {
  if (inputs.length < 2) {
    throw new ScreencastError("assemble_highlights requires at least two clips.");
  }
  const { w, h } = producedDims(opts);
  const fps = opts.fps ?? DEFAULT_PRODUCE_FPS;
  const rate = opts.audioRate ?? DEFAULT_AUDIO_RATE;
  const transition = opts.transition ?? "cut";
  const d = opts.duration ?? DEFAULT_TRANSITION_DUR;
  const n = inputs.length;
  const vf = videoNormalizeChain(w, h, fps);
  const af = audioNormalizeChain(rate);

  // If any clip has audio, the output carries audio: clips that lack a track get
  // a matching length of generated silence, so a single video-only clip no
  // longer drops audio from the whole result. If no clip has audio, stay
  // video-only.
  const anyAudio = clipHasAudio.some(Boolean);

  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    parts.push(`[${i}:v]${vf}[v${i}]`);
    if (!anyAudio) continue;
    if (clipHasAudio[i]) {
      // Pad or trim each track to its clip's video length, so audio joins
      // where the video does (#205).
      const dur = durations[i] ?? Number.NaN;
      const fit = Number.isFinite(dur) && dur > 0 ? `,apad,atrim=duration=${round3(dur)}` : "";
      parts.push(`[${i}:a]${af}${fit}[a${i}]`);
    } else {
      const dur = durations[i] ?? Number.NaN;
      if (!Number.isFinite(dur) || dur <= 0) {
        throw new ScreencastError(
          `clip ${i} has no audio track and its duration is unknown, so a ` +
            `matching silent track cannot be generated.`,
        );
      }
      parts.push(`anullsrc=channel_layout=stereo:sample_rate=${rate}:d=${dur}[a${i}]`);
    }
  }

  const maps: string[] = [];
  if (transition === "cut") {
    if (anyAudio) {
      const labels = inputs.map((_, i) => `[v${i}][a${i}]`).join("");
      parts.push(`${labels}concat=n=${n}:v=1:a=1[vout][aout]`);
      maps.push("-map", "[vout]", "-map", "[aout]");
    } else {
      const labels = inputs.map((_, i) => `[v${i}]`).join("");
      parts.push(`${labels}concat=n=${n}:v=1:a=0[vout]`);
      maps.push("-map", "[vout]");
    }
  } else {
    validateTransition(transition);
    if (durations.length !== n) {
      throw new ScreencastError(
        `a ${transition} transition needs a duration for each of the ${n} clips.`,
      );
    }
    if (!Number.isFinite(d) || d <= 0) {
      throw new ScreencastError("transition duration must be a positive number.");
    }
    // Every clip must be longer than the transition, or xfade offsets collapse
    // (a too-short or unknown-duration clip yields overlapping/garbled cuts).
    const badClip = durations.findIndex((dur) => !Number.isFinite(dur) || dur <= d);
    if (badClip !== -1) {
      throw new ScreencastError(
        `clip ${badClip} (${durations[badClip]}s) must be longer than the ` +
          `${d}s ${transition} transition. Use a shorter transition or trim fewer frames.`,
      );
    }
    const offsets = xfadeOffsets(durations, d);
    let vPrev = "v0";
    for (let m = 1; m < n; m++) {
      const out = m === n - 1 ? "vout" : `vx${m}`;
      parts.push(
        `[${vPrev}][v${m}]xfade=transition=${transition}:duration=${d}:offset=${offsets[m - 1]}[${out}]`,
      );
      vPrev = out;
    }
    maps.push("-map", "[vout]");
    if (anyAudio) {
      let aPrev = "a0";
      for (let m = 1; m < n; m++) {
        const out = m === n - 1 ? "aout" : `ax${m}`;
        parts.push(`[${aPrev}][a${m}]acrossfade=d=${d}[${out}]`);
        aPrev = out;
      }
      maps.push("-map", "[aout]");
    }
  }

  return [
    "-y",
    ...inputs.flatMap((f) => ["-i", f]),
    "-filter_complex", parts.join(";"),
    ...maps,
    ...encodeTail({ quality: opts.quality ?? DEFAULT_QUALITY, audio: anyAudio ? "aac" : "none", faststart: true }),
    output,
  ];
}

export interface TitleCardOptions {
  width?: number;
  height?: number;
  duration?: number;
  fps?: number;
  bg?: string;
  fontColor?: string;
  fontSize?: number;
  quality?: Quality;
  /** The title text itself, for the .ass path (a subtitle or animation). */
  text?: string;
  /** A smaller second line (#423). */
  subtitle?: string;
  /** How the text comes in (#423); with a subtitle, default fade. */
  animation?: TextAnimation;
  /** Gradient from bg (top) to this color (bottom) (#423). */
  bgTo?: string;
  /** An image filling the card behind the text (#423). */
  bgImage?: string;
  /** Where the caller writes the .ass a subtitle or animation needs, and the bundled fonts. */
  assFile?: string;
  fontsDir?: string;
  /** A QR code on the card (#434), where the caller writes its PNG, and a
   * prefix that keeps the overlay's labels unique in a larger graph. */
  qr?: QrOptions | undefined;
  qrFile?: string;
  tag?: string;
}

/** A card's QR code (#434): the PNG the caller writes to `file`, and how it was drawn. */
export type CardQr = QrPlacement & { file: string };

/** Generate a standalone title clip: a solid background with centered text from
 * a font file and a temp text file (so arbitrary text needs no inline
 * escaping), plus a silent stereo track so it composes with audio-bearing
 * clips. Caller resolves fontFile (a bundled weight) and writes textFile. */
export const DEFAULT_TITLE_DURATION = 3;

export function buildTitleCardArgs(
  textFile: string,
  fontFile: string,
  output: string,
  opts: TitleCardOptions = {},
): string[] {
  return buildTitleCard(textFile, fontFile, output, opts).args;
}

/** The title card's ffmpeg args, and the .ass the caller writes to
 * opts.assFile first when the card has a subtitle or animation (#423). */
export function buildTitleCard(
  textFile: string,
  fontFile: string,
  output: string,
  opts: TitleCardOptions = {},
): { args: string[]; ass?: string; qr?: CardQr } {
  const { w, h } = producedDims(opts);
  const card = titleCardParts(textFile, fontFile, { ...opts, width: w, height: h, fps: opts.fps ?? DEFAULT_PRODUCE_FPS, fontSize: opts.fontSize ?? 96 });
  const args = [
    "-y",
    "-f", "lavfi", "-i", card.color,
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
    "-vf", card.draw,
    "-shortest",
    ...encodeTail({ quality: opts.quality ?? DEFAULT_QUALITY, audio: "aac", faststart: true }),
    output,
  ];
  return { args, ...(card.ass && { ass: card.ass }), ...(card.qr && { qr: card.qr }) };
}

/** A title card's two filters: the `color` source (size, length, rate, and
 * background) and the centered `drawtext` over it. Shared by title_card and
 * the pipeline's title_card step (#367). With a QR code (#434), `draw` also
 * overlays its PNG, which the caller writes to `qr.file` first. Pure;
 * validates the options. */
export function titleCardParts(
  textFile: string,
  fontFile: string,
  opts: TitleCardOptions & { width: number; height: number; fps: number; fontSize: number },
): { color: string; draw: string; duration: number; ass?: string; qr?: CardQr } {
  const dur = opts.duration ?? DEFAULT_TITLE_DURATION;
  const bg = validateColor(opts.bg ?? "black", "bg");
  const bgTo = opts.bgTo === undefined ? null : validateColor(opts.bgTo, "bgTo");
  const fontColor = validateColor(opts.fontColor ?? "white", "fontColor");
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new ScreencastError("title duration must be a positive number.");
  }
  if (!Number.isInteger(opts.fontSize) || opts.fontSize <= 0) {
    throw new ScreencastError("fontSize must be a positive integer.");
  }
  const draw =
    `drawtext=fontfile=${escapeFilterPath(fontFile)}:` +
    `textfile=${escapeFilterPath(textFile)}:expansion=none:` +
    `fontcolor=${fontColor}:fontsize=${opts.fontSize}:` +
    `x=(w-text_w)/2:y=(h-text_h)/2:` +
    `shadowcolor=black@0.5:shadowx=2:shadowy=2`;
  const size = `${opts.width}x${opts.height}`;
  // The background: an image filling the card, a top-to-bottom gradient, or a color (#423).
  const color = opts.bgImage
    ? `movie=filename=${escapeFilterPath(opts.bgImage)},scale=${opts.width}:${opts.height}:force_original_aspect_ratio=increase,` +
      `crop=${opts.width}:${opts.height},setsar=1,loop=loop=-1:size=1,trim=duration=${dur},fps=${opts.fps},format=yuv420p`
    : bgTo
      ? `gradients=s=${size}:c0=${bg}:c1=${bgTo}:x0=0:y0=0:x1=0:y1=${opts.height}:nb_colors=2:speed=0:d=${dur}:r=${opts.fps}`
      : `color=c=${bg}:s=${size}:d=${dur}:r=${opts.fps}`;
  let text = draw;
  let ass: string | undefined;
  if (opts.subtitle || (opts.animation && opts.animation !== "none")) {
    // Drawn by libass from an .ass the caller writes: two lines, animated.
    ass = titleAss(
      { text: readTitleText(opts), ...(opts.subtitle && { subtitle: opts.subtitle }), ...(opts.animation && { animation: opts.animation }), ...(opts.fontColor && { fontColor: opts.fontColor }), fontSize: opts.fontSize },
      opts.width,
      opts.height,
      dur,
    );
    text = subtitlesFilter(opts.assFile ?? "<title.ass>", opts.fontsDir ?? "<fonts>", null);
  }
  if (!opts.qr) return { color, draw: text, duration: dur, ...(ass && { ass }) };
  // The QR code (#434): a PNG laid over the finished card, held for its length.
  // Black on the card when the background is light enough all the way, else on a white plate.
  const file = opts.qrFile ?? "<qr.png>";
  const qr = placeQr(opts.qr, opts, opts.bgImage ? null : bgTo ? [bg, bgTo] : [bg]);
  const t = opts.tag ?? "card";
  return {
    color,
    draw: `${text}[${t}t];movie=filename=${escapeFilterPath(file)}[${t}q];[${t}t][${t}q]overlay=${qr.x}:${qr.y}`,
    duration: dur,
    ...(ass && { ass }),
    qr: { ...qr, file },
  };
}

/** The card's text for the .ass path: given inline, since it is escaped there. */
function readTitleText(opts: { text?: string }): string {
  if (!opts.text) throw new ScreencastError("Internal: a subtitled or animated title card needs its text.");
  return opts.text;
}

export interface MusicBedOptions {
  musicVolume?: number;
  fadeIn?: number;
  fadeOut?: number;
  duck?: boolean;
}

/** The filter steps that lay the music stream `music` (an input label such as
 * [1:a]) under the audio labelled `base`, ending in `out`. With a null base
 * there is no other audio, and the music alone is the result. The music
 * fades in and out over `durationSec` at its level; with `duck` it is
 * compressed under the base. `endTrim` cuts the looped music at durationSec,
 * for a graph run without -t. Shared by music_bed and the pipeline music
 * step (#367). Pure. */
export function musicMixSteps(
  music: string,
  base: string | null,
  durationSec: number,
  opts: MusicBedOptions & { endTrim?: boolean },
  out: string,
  tag = "",
): string[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new ScreencastError("video duration must be known and positive.");
  }
  const vol = opts.musicVolume ?? (base ? 0.25 : 0.8);
  const fin = opts.fadeIn ?? 1;
  const fout = opts.fadeOut ?? 2;
  for (const [v, label] of [[vol, "musicVolume"], [fin, "fadeIn"], [fout, "fadeOut"]] as const) {
    if (!Number.isFinite(v) || v < 0) {
      throw new ScreencastError(`${label} must be a non-negative number.`);
    }
  }
  const fadeOutStart = Math.max(0, round3(durationSec - fout));
  const trim = opts.endTrim ? `atrim=end=${round3(durationSec)},` : "";
  const musicChain = `${music}${trim}afade=t=in:st=0:d=${fin},afade=t=out:st=${fadeOutStart}:d=${fout},volume=${vol}`;
  if (!base) return [`${musicChain}${out}`];

  // normalize=0: amix otherwise scales every input by 1/N, dropping the
  // original track ~6 dB (#77). The music level is set by musicVolume alone.
  const mix = "amix=inputs=2:duration=first:dropout_transition=0:normalize=0";
  const steps = [`${musicChain}[${tag}music]`];
  if (!opts.duck) {
    steps.push(`${base}[${tag}music]${mix}${out}`);
    return steps;
  }
  // An input stream can feed two filters; a filter's output must be split.
  let main = base;
  let key = base;
  if (!/^\[\d+:a\]$/.test(base)) {
    main = `[${tag}base]`;
    key = `[${tag}key]`;
    steps.unshift(`${base}asplit${main}${key}`);
  }
  steps.push(`[${tag}music]${key}sidechaincompress=threshold=0.03:ratio=8:attack=20:release=300[${tag}ducked]`);
  steps.push(`${main}[${tag}ducked]${mix}${out}`);
  return steps;
}

/** Lay a music track under a video: loop/trim the music to the video duration,
 * fade it in/out, and set its level. When the video already has audio the two
 * are mixed (optionally ducking the music under the original via a sidechain).
 * The video stream is copied; only audio is re-encoded. */
export function buildMusicBedArgs(
  video: string,
  music: string,
  output: string,
  videoDuration: number,
  hasVideoAudio: boolean,
  opts: MusicBedOptions = {},
): string[] {
  const parts = musicMixSteps("[1:a]", hasVideoAudio ? "[0:a]" : null, videoDuration, opts, "[aout]");
  return [
    "-y",
    "-i", video,
    "-stream_loop", "-1", "-i", music,
    "-filter_complex", parts.join(";"),
    "-map", "0:v", "-map", "[aout]",
    "-t", String(videoDuration),
    // Music beds get a higher audio bitrate than speech.
    ...encodeTail({ video: ["-c:v", "copy"], audio: "aac", bitrate: "192k", faststart: true }),
    output,
  ];
}

// --- Aspect variants and platform export ----------------------------------

/** Option values shared by the tools, the pipeline steps and their schemas
 * (#309). */
export const ASPECTS = ["16:9", "9:16", "1:1", "4:5"] as const;
export type Aspect = (typeof ASPECTS)[number];
export const REFRAME_FITS = ["pad", "crop"] as const;
export type ReframeFit = (typeof REFRAME_FITS)[number];

/** Canonical target dimensions per aspect (even dims, social-ready). */
export const ASPECT_DIMS: Record<Aspect, { w: number; h: number }> = {
  "16:9": { w: 1920, h: 1080 },
  "9:16": { w: 1080, h: 1920 },
  "1:1": { w: 1080, h: 1080 },
  "4:5": { w: 1080, h: 1350 },
};

/** Filter chain to fit content into a WxH canvas. pad scales to fit and adds
 * bars (no content lost); crop scales to fill and center-crops the overflow. */
export function reframeFilter(w: number, h: number, fit: ReframeFit): string {
  if (fit === "crop") {
    return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
  }
  return (
    `scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`
  );
}

/** Re-aspect a video to a target aspect with pad (default) or crop. */
export function buildReframeArgs(
  input: string,
  output: string,
  aspect: Aspect,
  fit: ReframeFit = "pad",
  quality: Quality = DEFAULT_QUALITY,
): string[] {
  const dim = ASPECT_DIMS[aspect];
  if (!dim) throw new ScreencastError(`Unknown aspect "${aspect}".`);
  return [
    "-y", "-i", input,
    "-vf", `${reframeFilter(dim.w, dim.h, fit)},format=yuv420p`,
    ...encodeTail({ quality, audio: "copy", faststart: true }),
    output,
  ];
}

export const PLATFORMS = ["youtube", "instagram_reel", "tiktok", "x", "square", "steam_trailer", "vertical_reel"] as const;
export type Platform = (typeof PLATFORMS)[number];

interface PresetSpec {
  aspect: Aspect;
  fps: number;
  videoBitrate: string;
  bufsize: string;
  audioBitrate: string;
  /** Constant bitrate, padded with filler so it never dips below the rate
   * (Steam rejects trailers under 5 Mbps), at H.264 High profile. */
  cbr?: boolean;
  /** Footage fitted in a centred square over a blurred, filled copy of itself
   * (a vertical reel), instead of a pad or crop reframe. */
  blurFill?: boolean;
  /** Normalise loudness to -14 LUFS (one pass) and, when set, resample. */
  loudness?: { sampleRate?: number };
}

/** Export presets. steam_trailer and vertical_reel come from the Game-Systems
 * media-layer spec (#107). */
export const PLATFORM_PRESETS: Record<Platform, PresetSpec> = {
  youtube: { aspect: "16:9", fps: 30, videoBitrate: "8M", bufsize: "16M", audioBitrate: "192k" },
  instagram_reel: { aspect: "9:16", fps: 30, videoBitrate: "6M", bufsize: "12M", audioBitrate: "160k" },
  tiktok: { aspect: "9:16", fps: 30, videoBitrate: "6M", bufsize: "12M", audioBitrate: "160k" },
  x: { aspect: "16:9", fps: 30, videoBitrate: "5M", bufsize: "10M", audioBitrate: "128k" },
  square: { aspect: "1:1", fps: 30, videoBitrate: "6M", bufsize: "12M", audioBitrate: "160k" },
  steam_trailer: {
    aspect: "16:9", fps: 30, videoBitrate: "5.5M", bufsize: "11M", audioBitrate: "192k",
    cbr: true, loudness: { sampleRate: 48000 },
  },
  vertical_reel: {
    aspect: "9:16", fps: 30, videoBitrate: "6M", bufsize: "12M", audioBitrate: "160k",
    blurFill: true, loudness: {},
  },
};

/** A vertical-reel canvas: the footage fitted into a centred W x W square over
 * a blurred, darkened copy that fills W x H. Labels carry `tag`. Pure. */
export function blurFillFilter(w: number, h: number, tag = ""): string {
  return (
    `split=2[${tag}bg][${tag}fg];` +
    `[${tag}bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=20:2,eq=brightness=-0.08[${tag}b];` +
    `[${tag}fg]scale=${w}:${w}:force_original_aspect_ratio=decrease:force_divisible_by=2[${tag}f];` +
    `[${tag}b][${tag}f]overlay=(W-w)/2:(H-h)/2,setsar=1`
  );
}

/** The filter chain and encoder settings for a platform-ready file: reframe to
 * the platform aspect, cap fps, and encode H.264 at the platform's bitrate with
 * faststart. Shared by export_preset and pipeline. */
export function exportPresetParts(
  platform: Platform,
  fit: ReframeFit = "pad",
  tag = "",
): { vf: string; af?: string; encode: string[]; width: number; height: number } {
  const p = PLATFORM_PRESETS[platform];
  if (!p) throw new ScreencastError(`Unknown platform "${platform}".`);
  const dim = ASPECT_DIMS[p.aspect];
  const frame = p.blurFill ? blurFillFilter(dim.w, dim.h, tag) : reframeFilter(dim.w, dim.h, fit);
  const af = p.loudness
    ? // One-pass loudnorm resamples to 192 kHz; always bring it back (#188).
      `loudnorm=I=-14:TP=-1:LRA=11,aresample=${p.loudness.sampleRate ?? DEFAULT_AUDIO_RATE}`
    : undefined;
  return {
    vf: `${frame},fps=${p.fps},format=yuv420p`,
    ...(af ? { af } : {}),
    encode: [
      // A bitrate ladder, not a CRF preset, so the video args are explicit.
      ...encodeTail({
        video: [
          "-c:v", "libx264", "-preset", "medium",
          ...(p.cbr ? ["-profile:v", "high"] : []),
          "-b:v", p.videoBitrate,
          ...(p.cbr ? ["-minrate", p.videoBitrate, "-x264-params", "nal-hrd=cbr"] : []),
          "-maxrate", p.videoBitrate, "-bufsize", p.bufsize,
          "-pix_fmt", "yuv420p",
        ],
        audio: "aac",
        bitrate: p.audioBitrate,
      }),
      ...(p.loudness?.sampleRate ? ["-ar", String(p.loudness.sampleRate), "-ac", "2"] : []),
      "-r", String(p.fps),
      ...FASTSTART,
    ],
    width: dim.w,
    height: dim.h,
  };
}

export function buildExportPresetArgs(
  input: string,
  output: string,
  platform: Platform,
  fit: ReframeFit = "pad",
): string[] {
  const { vf, af, encode } = exportPresetParts(platform, fit);
  return ["-y", "-i", input, "-vf", vf, ...(af ? ["-af", af] : []), ...encode, output];
}
