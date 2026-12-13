/**
 * The scaffold every file-writing tool shares (#308): check the input exists,
 * then pick the output path, refusing a container the edit cannot write.
 * Kept in one place so a cross-cutting fix (#187 containers, #221 output
 * confinement) lands in every tool at once.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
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

/** Run `fn` with a new temp folder named screencast-<tag>-*, always removed
 * after it settles (#500): one shape for the 17 tools that need scratch
 * files, instead of a hand-written mkdtemp and finally in each. */
export async function withWorkDir<T>(tag: string, fn: (work: string) => Promise<T> | T): Promise<T> {
  const work = mkdtempSync(join(tmpdir(), `screencast-${tag}-`));
  try {
    return await fn(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Throw "<label> not found: <path>" unless `path` exists. */
export function requireInput(path: string, label = "Input file"): void {
  if (!existsSync(path)) throw new ScreencastError(`${label} not found: ${path}`);
}

/** A probed video's frame size, or "Could not read the size of <path>." (#500:
 * one wording, and sizes that stay non-null inside callbacks). */
export function requireSize(info: { width: number | null; height: number | null }, path: string): { width: number; height: number } {
  if (!info.width || !info.height) throw new ScreencastError(`Could not read the size of ${path}.`);
  return { width: info.width, height: info.height };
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

interface EditOutputOptions {
  overwrite?: boolean;
  /** Folder under SCREENCAST_HOME for a default name (default "edits"). */
  dir?: "edits" | "recordings" | "screenshots";
  /** Skip the H.264/AAC container check, for tools that write something else
   * (audio, GIF, subtitles, stream copies, stills). */
  anyContainer?: boolean;
  /** With anyContainer: the extensions a caller's output may end in (lower
   * case, with the dot), and the format that needs them, for the error (#640). */
  exts?: { allowed: string[]; format: string };
}

/** The output path for an edit: `output` when given (after the container
 * check), else `<dir>/<tag>-<stamp>-<rand><ext>`. */
export function editOutput(output: string | undefined, tag: string, ext: string, opts: EditOutputOptions = {}): string {
  if (!opts.anyContainer) assertEditContainer(output);
  if (output !== undefined && opts.exts) {
    const got = extname(output).toLowerCase();
    if (!opts.exts.allowed.includes(got)) {
      throw new ScreencastError(
        `${opts.exts.format} writes ${opts.exts.allowed.join(" or ")}; the output ends in ${got || "no extension"}. Change the output name or the format.`,
      );
    }
  }
  return resolveOutput(output, subdir(opts.dir ?? "edits"), `${tag}-${stamp()}-${rand()}${ext}`, opts.overwrite);
}
