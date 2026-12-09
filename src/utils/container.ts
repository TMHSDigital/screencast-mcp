/**
 * Which container an edit may write: the output extension an edit defaults
 * to, and the ones H.264/AAC cannot go in (#501: split from media.ts).
 */
import { extname } from "node:path";
import { ScreencastError } from "./errors.js";

/** The default output extension for an edit that encodes libx264/AAC: the
 * input's own container when it can hold those codecs, else .mp4 (a WebM
 * cannot, #187). */
export function editOutputExt(input: string, opts: { audio?: boolean } = {}): string {
  const ext = extname(input).toLowerCase();
  if (ext === ".mp4" || ext === ".mkv" || ext === ".mov") return ext;
  // Audio tools also keep an audio-only container they can encode to.
  if (opts.audio && AUDIO_ONLY_EXTS.has(ext)) return ext;
  return ".mp4";
}

const AUDIO_ONLY_EXTS = new Set([".wav", ".mp3", ".m4a"]);

/** True when the output path is an audio-only container (.wav/.mp3/.m4a). */
export function isAudioOnlyPath(path: string): boolean {
  return AUDIO_ONLY_EXTS.has(extname(path).toLowerCase());
}

/** Refuse an explicit output path whose container cannot hold the H.264/AAC
 * an edit writes, instead of ffmpeg's cryptic "Nothing was written" (#187). */
export function assertEditContainer(output: string | undefined): void {
  if (output === undefined) return;
  const ext = extname(output).toLowerCase();
  if (ext === ".webm" || ext === ".gif") {
    throw new ScreencastError(
      `This tool writes H.264/AAC, which a ${ext} file cannot hold. Use an .mp4, .mkv or .mov ` +
        `output, then convert (format: "webm") or export_gif the result.`,
    );
  }
}
