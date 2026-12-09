import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, sourceVideo, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildMusicBedArgs } from "../utils/produce.js";
import { editOutputExt } from "../utils/container.js";
import { musicFields } from "../utils/stepFields.js";

const inputSchema = {
  input: z.string().min(1).optional().describe("Path to the video."),
  video: z.string().min(1).optional().describe("Same as input."),
  music: musicFields.music.describe("Music audio file."),
  musicVolume: musicFields.musicVolume.describe("0..1 (default 0.25 over existing audio, 0.8 alone)."),
  fadeIn: musicFields.fadeIn.describe("Fade-in seconds (default 1)."),
  fadeOut: musicFields.fadeOut.describe("Fade-out seconds (default 2)."),
  duck: musicFields.duck.describe("Duck the music under the original audio (default false)."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "music_bed",
    {
      title: "Add Music Bed",
      description:
        "Lay music under a video: looped or trimmed to length, faded, leveled, and mixed with any " +
        "existing audio. Video is stream-copied.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        const video = sourceVideo(args);
        for (const f of [video, args.music]) {
          requireInput(f);
        }
        const info = await probeMedia(video);
        if (info.durationSec === null) {
          throw new ScreencastError(`Could not read duration of ${video}.`);
        }
        const ext = editOutputExt(video);
        const output = editOutput(args.output, "music", ext, { overwrite: args.overwrite });
        const ffArgs = buildMusicBedArgs(
          video,
          args.music,
          output,
          info.durationSec,
          info.audioCodec !== null,
          {
            musicVolume: args.musicVolume,
            fadeIn: args.fadeIn,
            fadeOut: args.fadeOut,
            duck: args.duck,
          },
        );
        await runEditJob(ffArgs, { output, durationSec: info.durationSec, extra });
        return okResponse({ outputPath: output, mixedWithOriginal: info.audioCodec !== null });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
