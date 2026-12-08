/**
 * Captions (#120): transcribe speech to SRT with FFmpeg 8's built-in whisper
 * filter (whisper.cpp, runs locally), and burn subtitles into a video.
 *
 * Whisper's SRT needs tidying: it numbers cues from 0 and lets consecutive
 * cues overlap (one starting before the previous ends), which some players
 * render as two stacked lines. normalizeSrt fixes both. Builders and the SRT
 * handling are pure.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ScreencastError } from "./errors.js";
import { homeRoot } from "./paths.js";
import { WORD_STYLES } from "./wordCaptions.js";
import { escapeFilterPath } from "./fonts.js";
import { type Quality } from "./targets.js";
import { encodeTail } from "./encode.js";

/** Env var naming the default whisper.cpp model file. */
export const WHISPER_MODEL_ENV = "SCREENCAST_WHISPER_MODEL";

/** Where a whisper model is looked for when no argument or env var names
 * one (#463): any ggml-*.bin dropped here, or downloaded by
 * `screencast-mcp setup --whisper-model`, works with no config change. */
export function whisperModelDir(home = homeRoot()): string {
  return join(home, "models");
}

const modelHint = (dir: string) =>
  `Run \`npx -y @tmhs/screencast-mcp setup --whisper-model base.en\` to download one into ${dir}, ` +
  `or put any whisper.cpp ggml-*.bin model there (from https://huggingface.co/ggerganov/whisper.cpp), ` +
  `pass its path as model, or set ${WHISPER_MODEL_ENV}.`;

export interface WhisperModelChoice {
  path: string;
  /** Where the choice came from. */
  source: "argument" | "env" | "models folder";
}

/** The ggml-*.bin files in the models folder, by name; [] when there is none. */
export function folderModels(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => /^ggml-.+\.bin$/i.test(f)).sort().map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** Which model a transcription would use, without requiring it: the
 * argument, else the env var, else the first model in the models folder. */
export function findWhisperModel(arg: string | undefined, env: NodeJS.ProcessEnv = process.env, dir = whisperModelDir()): WhisperModelChoice | null {
  if (arg && arg.trim()) return { path: arg, source: "argument" };
  const fromEnv = env[WHISPER_MODEL_ENV];
  if (fromEnv && fromEnv.trim()) return { path: fromEnv, source: "env" };
  const found = folderModels(dir)[0];
  return found ? { path: found, source: "models folder" } : null;
}

/** The model to use (findWhisperModel). It must exist. */
export function resolveWhisperModel(arg: string | undefined, env: NodeJS.ProcessEnv = process.env, dir = whisperModelDir()): string {
  const choice = findWhisperModel(arg, env, dir);
  if (!choice) throw new ScreencastError("No whisper model found.", modelHint(dir));
  if (!existsSync(choice.path)) throw new ScreencastError(`Whisper model not found: ${choice.path}`, modelHint(dir));
  return choice.path;
}

/** The share of a tool's progress a whisper pass reports when the tool does
 * other work too (pipeline, index_recording, #494): on CPU it often takes as
 * long as everything else. */
export const TRANSCRIBE_SPAN = 0.5;

/** Transcribe the input's audio to an SRT file (whisper wants 16 kHz).
 * `words` asks for one word per cue: max_len=1 makes whisper.cpp compute
 * token timestamps and split segments at every token (#173). */
export function buildTranscribeArgs(input: string, model: string, srtOut: string, language = "auto", words = false): string[] {
  if (!/^[a-z]{2,3}$|^auto$/.test(language)) {
    throw new ScreencastError(`language must be a code like "en" or "auto", got "${language}".`);
  }
  return [
    "-y", "-v", "error", "-i", input, "-vn",
    "-af",
    `aresample=16000,whisper=model=${escapeFilterPath(model)}:language=${language}:format=srt:` +
      `destination=${escapeFilterPath(srtOut)}:use_gpu=false` + (words ? ":max_len=1" : ""),
    "-f", "null", "-",
  ];
}

/** Word-level whisper output gives punctuation its own cue ("demo", "."),
 * often zero-length. Fold each punctuation-only cue into the cue before it
 * (keeping that cue's timing), so every cue is a spoken word. Pure. */
export function mergePunctuation(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const prev = out[out.length - 1];
    if (prev && !/[\p{L}\p{N}]/u.test(c.text)) prev.text += c.text.trim();
    else out.push({ ...c });
  }
  return out;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
  /** The cue's own number in the file it was read from, when parseSrt was
   * asked to keep it (cut_by_transcript matches cue numbers against it, #259). */
  index?: number;
}

const TIME = /(\d+):(\d{2}):(\d{2})[,.](\d{3})/;
const toSec = (m: RegExpMatchArray) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
function fmt(sec: number): string {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** Parse SRT into cues (tolerant of CRLF, 0-based numbering, blank lines).
 * With `index: true`, each cue keeps the number written above its timing
 * line, if any, so a cue can be named as the file numbers it (#259). */
export function parseSrt(srt: string, opts: { index?: boolean } = {}): Cue[] {
  const cues: Cue[] = [];
  for (const block of srt.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    const i = lines.findIndex((l) => l.includes("-->"));
    const header = lines[i];
    if (header === undefined) continue;
    const [a, b] = header.split("-->");
    const sa = a?.match(TIME);
    const sb = b?.match(TIME);
    if (!sa || !sb) continue;
    const text = lines.slice(i + 1).join("\n");
    if (!text) continue;
    const n = opts.index && i > 0 && /^\d+$/.test(lines[i - 1]!) ? Number(lines[i - 1]) : undefined;
    cues.push({ start: toSec(sa), end: toSec(sb), text, ...(n !== undefined && { index: n }) });
  }
  return cues;
}

/** Sort by start, end each cue no later than the next one starts (so cues
 * never overlap), and drop cues left with no duration. A kept `index` is
 * carried along; formatSrt renumbers from 1. Pure. */
export function normalizeCues(cues: Cue[]): Cue[] {
  const sorted = [...cues].sort((p, q) => p.start - q.start);
  return sorted
    .map((c, i) => {
      const next = sorted[i + 1];
      const end = next ? Math.min(c.end, next.start) : c.end;
      return { ...c, end };
    })
    .filter((c) => c.end > c.start);
}

/** Word-level cues ready to show: punctuation folded into its word first,
 * then normalized, which would otherwise drop the zero-length punctuation
 * cues before they could be merged. burn_subtitles, transcribe and the
 * pipeline all clean words this way (#489). Pure. */
export function wordCues(cues: Cue[]): Cue[] {
  return normalizeCues(mergePunctuation(cues));
}

export function formatSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n`).join("\n");
}

export const CAPTION_STYLE_NAMES = ["clean", "social"] as const;
export type CaptionStyle = (typeof CAPTION_STYLE_NAMES)[number];
/** Line styles plus the word-by-word ones (#424), as the tools take them. */
export const BURN_STYLE_NAMES = [...CAPTION_STYLE_NAMES, ...WORD_STYLES] as const;
export type BurnStyle = (typeof BURN_STYLE_NAMES)[number];

/** libass force_style overrides. SRT is laid out on a 288 px-tall canvas, so
 * sizes are relative to that: "clean" is a modest outlined line at the bottom;
 * "social" is large, bold, on a dark box, raised clear of app UI. */
export const CAPTION_STYLES: Record<CaptionStyle, string> = {
  clean: "FontName=Inter,FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1.5,Shadow=0,MarginV=16",
  social: "FontName=Inter,Bold=1,FontSize=22,PrimaryColour=&H00FFFFFF,BackColour=&H99000000,BorderStyle=3,Outline=6,Shadow=0,MarginV=40",
};

/** The subtitles filter; shared by burn_subtitles and pipeline (#244). Pure. */
export function subtitlesFilter(subtitles: string, fontsDir: string, style: CaptionStyle | null = "clean"): string {
  const force = style === null ? null : CAPTION_STYLES[style];
  if (force === undefined) throw new ScreencastError(`Unknown caption style "${style}".`);
  return (
    `subtitles=filename=${escapeFilterPath(subtitles)}:fontsdir=${escapeFilterPath(fontsDir)}` +
    (force ? `:force_style='${force}'` : "")
  );
}

/** Burn an SRT/ASS file into the video with the bundled font. A null style
 * keeps an .ass file's own styling instead of forcing one (#189). */
export function buildBurnSubtitlesArgs(
  input: string,
  subtitles: string,
  output: string,
  fontsDir: string,
  style: CaptionStyle | null = "clean",
  quality: Quality = "standard",
): string[] {
  return [
    "-y", "-i", input,
    "-vf", subtitlesFilter(subtitles, fontsDir, style),
    ...encodeTail({ quality, audio: "copy" }),
    output,
  ];
}

/** Longest translation of one cue, in characters. */
export const MAX_TRANSLATED_CUE = 1000;

/**
 * Put translated text into a subtitle file's cues (#339): the same cues, same
 * timing, one translation each, in order. A count that does not match or an
 * empty line is rejected, since either means the cues drifted out of step
 * with their times. Line breaks inside a translation are kept. Pure.
 */
export function applyTranslations(cues: readonly Cue[], translations: readonly string[]): Cue[] {
  if (translations.length !== cues.length) {
    throw new ScreencastError(
      `Got ${translations.length} translations for ${cues.length} cues.`,
      "Translate every cue, in order, one string per cue (merge or split nothing).",
    );
  }
  return cues.map((c, i) => {
    const text = translations[i]!.replace(/\r\n/g, "\n").trim();
    if (!text) throw new ScreencastError(`Translation ${i + 1} is empty.`);
    if (text.length > MAX_TRANSLATED_CUE) throw new ScreencastError(`Translation ${i + 1} is over ${MAX_TRANSLATED_CUE} characters.`);
    // A blank line would end the cue early in the SRT.
    return { start: c.start, end: c.end, text: text.replace(/\n\s*\n/g, "\n") };
  });
}

/** Turn the " / " line-break markers of a translated cue back into line
 * breaks, but only as many as the source cue had: a spaced slash that is
 * part of the text ("and / or", "Ctrl / Cmd") stays a slash (#486). Pure. */
export function restoreLineBreaks(translated: string, sourceBreaks: number): string {
  let left = sourceBreaks;
  return translated.replace(/\s+\/\s+/g, (m) => (left-- > 0 ? "\n" : m));
}

/** `talk.srt` + "spa" -> `talk.spa.srt`. Pure. */
export function translatedSrtPath(srt: string, language: string): string {
  return srt.replace(/\.srt$/i, "") + `.${language}.srt`;
}
