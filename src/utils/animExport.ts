/**
 * Export an animated GIF or WebP under a size budget (#124): encode, measure,
 * step down the settings ladder, and keep the first attempt that fits (or the
 * smallest). Shared by export_gif and pipeline.
 */
import { basename, dirname, extname, join } from "node:path";
import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { runAuxJob, runEditJob, probeDuration, type ToolExtra } from "./jobs.js";
import {
  animLadder,
  nextLadderIndex,
  buildAnimArgs,
  buildAnimPaletteArgs,
  DEFAULT_ANIM_FPS,
  DEFAULT_ANIM_WIDTH,
  DEFAULT_MAX_BYTES,
  MAX_ATTEMPTS,
  type AnimFormat,
  type AnimSettings,
} from "./anim.js";

export interface AnimExportOptions {
  format?: AnimFormat;
  maxBytes?: number;
  fps?: number;
  width?: number;
  start?: number;
  duration?: number;
}

export async function exportAnimation(input: string, output: string, opts: AnimExportOptions, extra?: ToolExtra) {
  const format: AnimFormat = opts.format ?? "gif";
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const full = await probeDuration(input);
  const clipSec = opts.duration ?? (full !== null ? full - (opts.start ?? 0) : null);
  const ladder = animLadder(format, opts.fps ?? DEFAULT_ANIM_FPS, opts.width ?? DEFAULT_ANIM_WIDTH);

  // Each attempt is its own sibling file so a later, smaller attempt never
  // has to overwrite an earlier one; the winner is renamed onto output.
  const ext = extname(output);
  // A random tag per call, as partial files have: never a name of the user's.
  const tag = randomBytes(4).toString("hex");
  const attemptPath = (i: number) => join(dirname(output), `${basename(output, ext)}.try.${tag}.${i}${ext}`);
  const attempts: Array<{ path: string; size: number; settings: AnimSettings }> = [];
  // A GIF's palette pass writes here (#473).
  const work = format === "gif" ? mkdtempSync(join(tmpdir(), "screencast-palette-")) : null;
  try {
    let index: number | null = 0;
    while (index !== null && attempts.length < MAX_ATTEMPTS) {
      const settings = ladder[index];
      if (!settings) break;
      const path = attemptPath(attempts.length);
      const clip = { start: opts.start, duration: opts.duration };
      const palette = work ? join(work, `palette${attempts.length}.png`) : undefined;
      if (palette) await runAuxJob(buildAnimPaletteArgs(input, palette, settings, clip), { durationSec: clipSec, extra, span: [0, 0.35] });
      await runEditJob(buildAnimArgs(input, path, format, settings, clip, palette), {
        output: path,
        durationSec: clipSec,
        extra,
        ...(palette ? { span: [0.35, 1] as const } : {}),
      });
      const size = statSync(path).size;
      attempts.push({ path, size, settings });
      if (size <= maxBytes) break;
      index = nextLadderIndex(index, size, maxBytes, ladder.length);
    }
    const fits = attempts.find((a) => a.size <= maxBytes);
    const chosen = fits ?? attempts.reduce((a, b) => (b.size < a.size ? b : a));
    renameSync(chosen.path, output);
    return {
      outputPath: output,
      format,
      sizeBytes: chosen.size,
      maxBytes,
      withinBudget: chosen.size <= maxBytes,
      settings: chosen.settings,
      attempts: attempts.map((a) => ({ ...a.settings, sizeBytes: a.size })),
      ...(fits
        ? {}
        : {
            note:
              `Could not get under ${maxBytes} bytes; kept the smallest attempt. ` +
              "Export a shorter clip (start/duration), or try format: 'webp'.",
          }),
    };
  } finally {
    for (const a of attempts) rmSync(a.path, { force: true });
    if (work) rmSync(work, { recursive: true, force: true });
  }
}
