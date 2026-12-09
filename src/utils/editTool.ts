/**
 * The scaffold every file-writing tool shares (#308): check the input exists,
 * then pick the output path, refusing a container the edit cannot write.
 * Kept in one place so a cross-cutting fix (#187 containers, #221 output
 * confinement) lands in every tool at once.
 */
import { existsSync } from "node:fs";
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { assertEditContainer } from "./container.js";
import { resolveOutput, subdir, stamp, rand } from "./paths.js";

/** The `overwrite` field every file-writing tool takes (#360): one copy, so
 * the wording cannot drift. It is repeated in tools/list once per tool, so
 * every byte here counts about 40 times against the budget. */
export const overwriteField = z.boolean().optional().describe("Replace an existing output.");

/** The `output` field of a tool that writes under SCREENCAST_HOME/edits. */
export const editOutputField = z.string().optional().describe("Output path; default SCREENCAST_HOME/edits.");

/** Throw "<label> not found: <path>" unless `path` exists. */
export function requireInput(path: string, label = "Input file"): void {
  if (!existsSync(path)) throw new ScreencastError(`${label} not found: ${path}`);
}

/** Throw "Input has no audio stream: <path>" unless the probe found one
 * (#489: one wording for every audio tool). */
export function requireAudio(info: { audioCodec: string | null }, input: string): void {
  if (!info.audioCodec) throw new ScreencastError(`Input has no audio stream: ${input}`);
}

/** The source video of a tool that also accepts the older name `video` for
 * it (#489): `input`, as every other tool calls it, else `video`. */
export function sourceVideo(args: { input?: string; video?: string }): string {
  if (args.input && args.video && args.input !== args.video) {
    throw new ScreencastError("input and video name the same thing; pass one.");
  }
  const path = args.input ?? args.video;
  if (!path) throw new ScreencastError("Pass input: the path to the video.");
  return path;
}

export interface EditOutputOptions {
  overwrite?: boolean;
  /** Folder under SCREENCAST_HOME for a default name (default "edits"). */
  dir?: "edits" | "recordings" | "screenshots";
  /** Skip the H.264/AAC container check, for tools that write something else
   * (audio, GIF, subtitles, stream copies, stills). */
  anyContainer?: boolean;
}

/** The output path for an edit: `output` when given (after the container
 * check), else `<dir>/<tag>-<stamp>-<rand><ext>`. */
export function editOutput(output: string | undefined, tag: string, ext: string, opts: EditOutputOptions = {}): string {
  if (!opts.anyContainer) assertEditContainer(output);
  return resolveOutput(output, subdir(opts.dir ?? "edits"), `${tag}-${stamp()}-${rand()}${ext}`, opts.overwrite);
}
