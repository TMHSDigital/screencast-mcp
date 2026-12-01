import { z } from "zod";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia, hasFilter } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildBurnSubtitlesArgs, BURN_STYLE_NAMES, mergePunctuation, normalizeCues, parseSrt } from "../utils/captions.js";
import { buildWordAss, isWordStyle, wordCaptionFields } from "../utils/wordCaptions.js";
import { bundledFontPath } from "../utils/fonts.js";
import { editOutputExt } from "../utils/media.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  subtitles: z.string().min(1).describe("Path to an .srt (e.g. from transcribe) or .ass subtitle file."),
  style: z
    .enum(BURN_STYLE_NAMES)
    .optional()
    .describe(
      "clean (default for .srt): outlined line. social: big bold text on a dark box. Word by word (best from transcribe " +
        "words: true): karaoke, pop, box, word. .ass keeps its own styling unless set.",
    ),
  ...wordCaptionFields,
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "burn_subtitles",
    {
      title: "Burn In Subtitles",
      description:
        "Burn SRT/ASS subtitles (e.g. from transcribe) into a video in the bundled font, as lines or word by word.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      let work: string | null = null;
      try {
        requireFfmpeg();
        for (const f of [args.input, args.subtitles]) {
          if (!existsSync(f)) throw new ScreencastError(`File not found: ${f}`);
        }
        if (!hasFilter("subtitles")) {
          throw new ScreencastError("This ffmpeg has no subtitles filter (it needs libass).", "Install a full ffmpeg build, e.g. `winget install Gyan.FFmpeg`.");
        }
        const isAss = /\.(ass|ssa)$/i.test(args.subtitles);
        const ext = editOutputExt(args.input);
        const output = editOutput(args.output, "subtitled", ext, { overwrite: args.overwrite });
        const fontsDir = dirname(bundledFontPath("regular"));
        const info = await probeMedia(args.input);
        const style = args.style ?? (isAss ? null : "clean");
        let file = args.subtitles;
        if (isWordStyle(style)) {
          // Word styles are drawn from an .ass written for this video's size (#424).
          if (isAss) throw new ScreencastError("Word-by-word styles need an .srt (word timing), not an .ass file.");
          if (!info.width || !info.height) throw new ScreencastError(`Could not read the size of ${args.input}.`);
          const cues = mergePunctuation(normalizeCues(parseSrt(readFileSync(args.subtitles, "utf8"))));
          if (cues.length === 0) throw new ScreencastError(`No cues in ${args.subtitles}.`);
          work = mkdtempSync(join(tmpdir(), "screencast-words-"));
          file = join(work, "words.ass");
          writeFileSync(file, buildWordAss(cues, info.width, info.height, style, args).ass);
        }
        await runEditJob(buildBurnSubtitlesArgs(args.input, file, output, fontsDir, isWordStyle(style) ? null : style), {
          output,
          durationSec: info.durationSec,
          extra,
        });
        return okResponse({ outputPath: output, style: style ?? "file" });
      } catch (error) {
        return errorResponse(error);
      } finally {
        if (work) rmSync(work, { recursive: true, force: true });
      }
    },
  );
}
