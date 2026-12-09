import { z } from "zod";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, sourceVideo, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { editOutputExt } from "../utils/container.js";
import { markersOrChapters, readMarkers, writeMarkers } from "../utils/chapters.js";
import { formatSrt } from "../utils/captions.js";
import { sidecarPath } from "../utils/sidecars.js";
import {
  buildNarrateArgs,
  narrationCues,
  placementWarnings,
  resolveLines,
  synthesize,
  wavDurationSec,
  MAX_RATE,
  MIN_RATE,
  type Placement,
} from "../utils/narrate.js";

const inputSchema = {
  input: z.string().min(1).optional().describe("Path to the video."),
  video: z.string().min(1).optional().describe("Same as input."),
  lines: z
    .array(
      z.object({
        t: z.number().nonnegative().optional().describe("Seconds."),
        marker: z.string().optional().describe("Or a marker label."),
        text: z.string().min(1),
      }),
    )
    .min(1),
  voice: z.string().optional().describe("Voice name or part (doctor lists them)."),
  rate: z.number().min(MIN_RATE).max(MAX_RATE).optional().describe("Default 1."),
  duck: z.boolean().optional().describe("Duck the original audio (default true)."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "narrate",
    {
      title: "Narrate",
      description:
        "Offline voiceover with the built-in Windows voices: speaks each line at its time or marker " +
        "over the audio, plus an SRT.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      let work: string | null = null;
      try {
        requireFfmpeg();
        const video = sourceVideo(args);
        requireInput(video);
        const info = await probeMedia(video);
        if (info.durationSec === null) throw new ScreencastError(`Could not read duration of ${video}.`);
        const needsMarkers = args.lines.some((l) => l.marker !== undefined);
        const markers = needsMarkers ? (await markersOrChapters(video, extra.signal)).markers : [];
        const lines = resolveLines(args.lines, markers);
        const output = editOutput(args.output, "narrated", editOutputExt(video), { overwrite: args.overwrite });
        // The .srt beside the result is an output too: never clobber one without overwrite (#256).
        const srtPath = sidecarPath(output, "srt");
        if (!args.overwrite && existsSync(srtPath)) throw new ScreencastError(`Output already exists: ${srtPath}. Pass overwrite: true to replace it.`);

        work = mkdtempSync(join(tmpdir(), "screencast-tts-"));
        const wavs = lines.map((_, i) => join(work!, `line-${i}.wav`));
        const voice = await synthesize(
          lines.map((l, i) => ({ text: l.text, path: wavs[i]! })),
          { voice: args.voice, rate: args.rate, signal: extra.signal },
        );
        const placed: Placement[] = lines.map((l, i) => ({ ...l, durationSec: wavDurationSec(readFileSync(wavs[i]!)) }));
        const warnings = placementWarnings(placed, info.durationSec);

        const ffArgs = buildNarrateArgs(video, wavs, output, placed, info.durationSec, {
          hasAudio: info.audioCodec !== null,
          channels: info.channels,
          duck: args.duck,
        });
        await runEditJob(ffArgs, { output, durationSec: info.durationSec, extra });

        writeFileSync(srtPath, formatSrt(narrationCues(placed, info.durationSec)));
        // Timing is unchanged, so the input's markers still hold.
        const inputMarkers = readMarkers(video);
        // Under the output's own name, never a same-stem file's earlier sidecar (#394).
        if (inputMarkers.length > 0) writeMarkers(output, inputMarkers, undefined, sidecarPath(output, "markers.json"));

        return okResponse({
          outputPath: output,
          srtPath,
          voice,
          lines: placed.map((p) => ({ t: p.t, durationSec: Math.round(p.durationSec * 100) / 100 })),
          mixedWithOriginal: info.audioCodec !== null,
          ...(warnings.length ? { warnings } : {}),
        });
      } catch (error) {
        return errorResponse(error);
      } finally {
        if (work) rmSync(work, { recursive: true, force: true });
      }
    },
  );
}
