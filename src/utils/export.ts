/**
 * Export control for edits (#428): codec, encoder (CPU or a hardware one),
 * quality (crf) or bitrate, a size target (maxBytes, two-pass where the
 * encoder supports it), container, audio codec and bitrate, and pixel
 * format. exportArgs is pure; the encoder trial and the encoder list are
 * the only parts that run ffmpeg.
 */
import { z } from "zod";
import { spawnSync } from "node:child_process";
import { ScreencastError } from "./errors.js";
import { requireFfmpeg, runCapture } from "./ffmpeg.js";
import type { Quality } from "./encode.js";
import { AAC_BITRATE, QUALITY_PRESETS } from "./encode.js";

/** Opus at this rate is about as clear as AAC at the house rate. */
const OPUS_BITRATE = "128k";

export const EXPORT_CODECS = ["h264", "hevc", "av1", "vp9", "prores"] as const;
export const EXPORT_ENCODERS = ["auto", "cpu", "nvenc", "qsv", "amf"] as const;
export const EXPORT_CONTAINERS = ["mp4", "mov", "mkv", "webm"] as const;
export type ExportCodec = (typeof EXPORT_CODECS)[number];
export type ExportContainer = (typeof EXPORT_CONTAINERS)[number];
type Hw = "nvenc" | "qsv" | "amf";

const rate = z.string().regex(/^\d+(\.\d+)?[kKmM]?$/, "a bitrate like 8M or 192k");

export const exportSchema = z
  .object({
    codec: z.enum(EXPORT_CODECS).optional(),
    encoder: z.enum(EXPORT_ENCODERS).optional(),
    crf: z.number().int().min(0).max(63).optional(),
    bitrate: rate.optional(),
    maxBytes: z.number().int().min(100_000).optional().describe("Size target; sets the bitrate."),
    container: z.enum(EXPORT_CONTAINERS).optional(),
    audioCodec: z.enum(["aac", "opus", "pcm"]).optional(),
    audioBitrate: rate.optional(),
    pixFmt: z.enum(["yuv420p", "yuv422p", "yuv444p", "10bit"]).optional(),
  })
  .describe("Codec, encoder, rate control and container for the result.");

export type ExportSpec = z.infer<typeof exportSchema>;

/** The CPU encoder per codec. */
export const CPU_ENCODERS: Record<ExportCodec, string> = {
  h264: "libx264",
  hevc: "libx265",
  av1: "libsvtav1",
  vp9: "libvpx-vp9",
  prores: "prores_ks",
};

/** The hardware encoder for a codec, where one exists. */
export function hwEncoderName(codec: ExportCodec, hw: Hw): string | null {
  if (codec === "vp9" || codec === "prores") return null;
  return `${codec}_${hw}`;
}

export function defaultContainer(codec: ExportCodec): ExportContainer {
  return codec === "prores" ? "mov" : codec === "vp9" ? "webm" : "mp4";
}

/** Which codecs each container holds here (a narrow, playable set). */
const CONTAINS: Record<ExportContainer, readonly ExportCodec[]> = {
  mp4: ["h264", "hevc", "av1", "vp9"],
  mov: ["h264", "hevc", "prores"],
  mkv: ["h264", "hevc", "av1", "vp9", "prores"],
  webm: ["vp9", "av1"],
};

/** Bits per second from "8M", "192k" or "500000". */
export function parseRate(r: string): number {
  const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(r);
  if (!m) throw new ScreencastError(`Not a bitrate: "${r}".`);
  const mult = m[2]!.toLowerCase() === "m" ? 1e6 : m[2]!.toLowerCase() === "k" ? 1e3 : 1;
  return Math.round(Number(m[1]) * mult);
}

/** The video bitrate (bps) that makes `durationSec` of video plus audio fit
 * `maxBytes`, leaving 2% for the container. */
export function targetVideoRate(maxBytes: number, durationSec: number, audioBps: number): number {
  if (!(durationSec > 0)) throw new ScreencastError("maxBytes needs the result's length, which is unknown.");
  const bps = (maxBytes * 8 * 0.98) / durationSec - audioBps;
  if (bps < 50_000) throw new ScreencastError(`maxBytes ${maxBytes} is too small for ${Math.round(durationSec)}s of video (under 50 kbps left after the audio).`);
  return Math.floor(bps);
}

export interface ResolvedExport {
  codec: ExportCodec;
  /** The ffmpeg encoder name that will run. */
  encoder: string;
  container: ExportContainer;
  video: string[];
  audio: string[];
  faststart: boolean;
  /** Two passes: the first's args replace the output with these. */
  twoPass: boolean;
  /** Where a two-pass run keeps its stats (the caller's temp dir). */
  passlog?: string;
  /** What the export does, for the result. */
  summary: string;
}

const PIX: Record<string, string> = { yuv420p: "yuv420p", yuv422p: "yuv422p", yuv444p: "yuv444p" };

/**
 * The encoder and audio args for an export spec. `encoder` is the ffmpeg
 * encoder chosen (resolveExportEncoder); `durationSec` is the result's
 * length, needed for maxBytes. Pure.
 */
export function exportArgs(
  spec: ExportSpec,
  encoder: string,
  quality: Quality,
  durationSec: number | null,
  hasAudio: boolean,
  passlog?: string,
): ResolvedExport {
  const codec = spec.codec ?? "h264";
  const container = spec.container ?? defaultContainer(codec);
  if (!CONTAINS[container].includes(codec)) {
    throw new ScreencastError(`A ${container} file cannot hold ${codec}; use ${(Object.keys(CONTAINS) as ExportContainer[]).filter((c) => CONTAINS[c].includes(codec)).join(" or ")}.`);
  }
  if (spec.crf !== undefined && (spec.bitrate || spec.maxBytes)) throw new ScreencastError("Give crf (quality) or bitrate/maxBytes (size), not both.");
  if (spec.bitrate && spec.maxBytes) throw new ScreencastError("Give bitrate or maxBytes, not both.");
  const audioCodec = spec.audioCodec ?? (container === "webm" ? "opus" : codec === "prores" ? "pcm" : "aac");
  if (container === "webm" && audioCodec !== "opus") throw new ScreencastError("A webm file needs opus audio.");
  if (container === "mp4" && audioCodec === "pcm") throw new ScreencastError("An mp4 file cannot hold pcm audio; use mov or mkv.");
  const audioBps = audioCodec === "pcm" ? 1_536_000 : parseRate(spec.audioBitrate ?? (audioCodec === "opus" ? OPUS_BITRATE : AAC_BITRATE));
  const audio = !hasAudio
    ? []
    : audioCodec === "pcm"
      ? ["-c:a", "pcm_s16le"]
      : ["-c:a", audioCodec === "opus" ? "libopus" : "aac", "-b:a", spec.audioBitrate ?? (audioCodec === "opus" ? OPUS_BITRATE : AAC_BITRATE)];

  if (codec === "prores") {
    // A fixed-quality intermediate (#487): no size or quality target applies,
    // and the profile follows the chroma (422 HQ, or 4444 for yuv444p).
    const given = spec.crf !== undefined ? "crf" : spec.bitrate ? "bitrate" : spec.maxBytes ? "maxBytes" : null;
    if (given) throw new ScreencastError(`ProRes is fixed-quality: ${given} does not apply. Leave it out, or use h264/hevc for a size or quality target.`);
    if (spec.pixFmt === "yuv420p") throw new ScreencastError("ProRes has no 4:2:0 format: use pixFmt yuv422p (422 HQ) or yuv444p (4444).");
  }
  const hw = /_(nvenc|qsv|amf)$/.exec(encoder)?.[1] as Hw | undefined;
  const q = QUALITY_PRESETS[quality];
  const target = spec.maxBytes ? targetVideoRate(spec.maxBytes, durationSec ?? 0, hasAudio ? audioBps : 0) : spec.bitrate ? parseRate(spec.bitrate) : null;
  const tenBit = spec.pixFmt === "10bit";
  const prores4444 = codec === "prores" && spec.pixFmt === "yuv444p";
  const pix =
    codec === "prores"
      ? prores4444
        ? "yuv444p10le"
        : "yuv422p10le"
      : tenBit
        ? hw
          ? "p010le"
          : "yuv420p10le"
        : hw
          ? "nv12"
          : (PIX[spec.pixFmt ?? "yuv420p"] ?? "yuv420p");
  const v: string[] = ["-c:v", encoder];
  // Two passes give the size target its accuracy, where the encoder has them.
  const twoPass = !!spec.maxBytes && (encoder === "libx264" || encoder === "libvpx-vp9");
  const crf = spec.crf ?? (codec === "av1" ? q.crf + 10 : codec === "vp9" ? q.crf + 8 : codec === "hevc" ? q.crf + 4 : q.crf);
  const vbv = (bps: number) => ["-b:v", String(bps), "-maxrate", String(Math.round(bps * 1.2)), "-bufsize", String(bps * 2)];
  if (codec === "prores") {
    v.push("-profile:v", prores4444 ? "4" : "3", "-vendor", "apl0");
  } else if (hw) {
    const preset = hw === "nvenc" ? { draft: "p1", standard: "p4", high: "p6" }[quality] : hw === "qsv" ? { draft: "veryfast", standard: "medium", high: "slower" }[quality] : null;
    if (preset) v.push("-preset", preset);
    if (target !== null) v.push(...(hw === "amf" ? ["-rc", "vbr_peak"] : hw === "nvenc" ? ["-rc", "vbr"] : []), ...vbv(target));
    else if (hw === "nvenc") v.push("-rc", "vbr", "-cq", String(crf + 2), "-b:v", "0");
    else if (hw === "qsv") v.push("-global_quality", String(crf + 2));
    else v.push("-rc", "cqp", "-qp_i", String(crf + 2), "-qp_p", String(crf + 2));
  } else if (encoder === "libx264" || encoder === "libx265") {
    v.push("-preset", q.preset);
    if (target !== null) v.push(...vbv(target));
    else v.push("-crf", String(crf));
    if (encoder === "libx265") v.push("-tag:v", "hvc1", "-x265-params", "log-level=error");
  } else if (encoder === "libsvtav1" || encoder === "libaom-av1") {
    v.push(...(encoder === "libsvtav1" ? ["-preset", { draft: "12", standard: "8", high: "5" }[quality]] : ["-cpu-used", "6", "-row-mt", "1"]));
    if (target !== null) v.push("-b:v", String(target));
    else v.push("-crf", String(crf), ...(encoder === "libaom-av1" ? ["-b:v", "0"] : []));
  } else if (encoder === "libvpx-vp9") {
    v.push("-row-mt", "1", "-deadline", "good", "-cpu-used", quality === "high" ? "2" : "4");
    if (target !== null) v.push(...vbv(target));
    else v.push("-crf", String(crf), "-b:v", "0");
  } else {
    throw new ScreencastError(`Unsupported encoder ${encoder}.`);
  }
  v.push("-pix_fmt", pix);
  if (twoPass && passlog) v.push("-passlogfile", passlog);
  const how = target !== null ? `${Math.round(target / 1000)} kbps${twoPass ? ", two-pass" : ""}` : codec === "prores" ? (prores4444 ? "ProRes 4444" : "ProRes 422 HQ") : `crf ${crf}`;
  return {
    codec,
    encoder,
    container,
    video: v,
    audio,
    faststart: container === "mp4" || container === "mov",
    twoPass,
    ...(passlog && { passlog }),
    summary: `${codec} via ${encoder} (${how}), ${container}${hasAudio ? `, ${audioCodec} audio` : ""}`,
  };
}

/** For a two-pass run: the first pass's args from the second's (which
 * carry "-pass 2"): pass 1, no audio, nothing written. A mapped audio
 * graph may stay; -an drops its stream. */
export function firstPassArgs(args: readonly string[], output: string): string[] {
  const i = args.lastIndexOf(output);
  if (i === -1) throw new ScreencastError("Internal: the output is not in the args.");
  const out: string[] = [];
  const head = args.slice(0, i);
  for (let k = 0; k < head.length; k++) {
    const a = head[k]!;
    if (a === "-c:a" || a === "-b:a" || a === "-movflags" || a === "-map_chapters") {
      k++;
      continue;
    }
    out.push(a === "2" && head[k - 1] === "-pass" ? "1" : a);
  }
  return [...out, "-an", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"];
}

const encoderCache = new Map<string, boolean>();

/** This ffmpeg was built with the encoder. */
export function hasEncoder(name: string): boolean {
  const cached = encoderCache.get(`has:${name}`);
  if (cached !== undefined) return cached;
  let found: boolean;
  try {
    const r = spawnSync(requireFfmpeg().ffmpeg, helpArgs(name), { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    found = listsEncoder(name, r.stdout);
  } catch {
    found = false;
  }
  encoderCache.set(`has:${name}`, found);
  return found;
}

const helpArgs = (name: string) => ["-hide_banner", "-h", `encoder=${name}`];
const listsEncoder = (name: string, help: string | null | undefined) => new RegExp(`^Encoder ${name.replace(/[-]/g, "\\-")}\\b`, "m").test(help ?? "");

/** hasEncoder without blocking the event loop, sharing its cache (#498). */
async function hasEncoderAsync(name: string): Promise<boolean> {
  const cached = encoderCache.get(`has:${name}`);
  if (cached !== undefined) return cached;
  let found: boolean;
  try {
    found = listsEncoder(name, (await runCapture(requireFfmpeg().ffmpeg, helpArgs(name), 10_000)).stdout);
  } catch {
    found = false;
  }
  encoderCache.set(`has:${name}`, found);
  return found;
}

const trialCache = new Map<string, Promise<boolean>>();

/** A trial encode of a few frames: the encoder and its driver work here.
 * Asynchronous (#498): a stuck driver used to block the server for up to
 * 20 s per encoder. One trial per encoder per process. */
export function encoderWorks(name: string): Promise<boolean> {
  const cached = trialCache.get(name);
  if (cached) return cached;
  const trial = (async () => {
    if (!(await hasEncoderAsync(name))) return false;
    try {
      const r = await runCapture(
        requireFfmpeg().ffmpeg,
        ["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x256:r=30", "-frames:v", "3", "-c:v", name, "-f", "null", "-"],
        20_000,
      );
      return r.code === 0;
    } catch {
      return false;
    }
  })();
  trialCache.set(name, trial);
  return trial;
}

/**
 * The ffmpeg encoder for a spec: cpu is the codec's software encoder (AV1
 * falls back from SVT to libaom); a named hardware encoder must pass a trial;
 * auto takes the first hardware encoder that does, else cpu.
 */
export async function resolveExportEncoder(
  spec: ExportSpec,
  works: (name: string) => boolean | Promise<boolean> = encoderWorks,
  has: (name: string) => boolean = hasEncoder,
): Promise<{ encoder: string; note?: string }> {
  const codec = spec.codec ?? "h264";
  const choice = spec.encoder ?? "cpu";
  const cpu = () => {
    const name = codec === "av1" && !has("libsvtav1") ? "libaom-av1" : CPU_ENCODERS[codec];
    if (!has(name)) throw new ScreencastError(`This ffmpeg has no ${name} encoder for ${codec}.`, "Install a full build, e.g. `winget install Gyan.FFmpeg`.");
    return name;
  };
  if (choice === "cpu") return { encoder: cpu() };
  if (choice === "auto") {
    // The three trials run at once; the first that works, in this order, wins.
    const names = (["nvenc", "qsv", "amf"] as const).flatMap((hw) => hwEncoderName(codec, hw) ?? []);
    const ok = await Promise.all(names.map(async (name) => works(name)));
    const found = names.find((_, i) => ok[i]);
    if (found) return { encoder: found };
    return { encoder: cpu(), note: `No hardware ${codec} encoder works here; used ${cpu()}.` };
  }
  const name = hwEncoderName(codec, choice);
  if (!name) throw new ScreencastError(`There is no ${choice} encoder for ${codec}; use encoder "cpu".`);
  if (!(await works(name))) throw new ScreencastError(`The ${name} encoder failed a trial encode here.`, 'Use encoder "auto" (falls back to the CPU) or "cpu".');
  return { encoder: name };
}

/** For doctor: which encoders each codec has in this ffmpeg. */
export function exportEncoderList(): Record<ExportCodec, string[]> {
  const out = {} as Record<ExportCodec, string[]>;
  for (const codec of EXPORT_CODECS) {
    const names = [CPU_ENCODERS[codec], ...(codec === "av1" ? ["libaom-av1"] : []), ...(["nvenc", "qsv", "amf"] as const).map((h) => hwEncoderName(codec, h)).filter((n): n is string => !!n)];
    out[codec] = names.filter((n) => hasEncoder(n));
  }
  return out;
}
