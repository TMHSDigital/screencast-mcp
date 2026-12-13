import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, requireAudio, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { probeMedia, requireFfmpeg } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import {
  buildExtractAudioArgs,
  copyAudioExtension,
  type AudioFormat,
} from "../utils/media.js";

// Re-encode formats have a fixed container. `copy` keeps the source codec, so
// its container must match that codec (probed per call, see below) - a blanket
// .m4a writes a broken file for opus/vorbis/etc (#36).
const EXTENSION: Record<Exclude<AudioFormat, "copy">, string> = {
  mp3: "mp3",
  aac: "m4a",
  wav: "wav",
};

const inputSchema = {
  input: z.string().min(1).describe("Path to the source media."),
  format: z
    .enum(["mp3", "aac", "wav", "copy"])
    .describe("Audio output codec. copy keeps the source codec without re-encoding."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "extract_audio",
    {
      title: "Extract Audio",
      description:
        "Extract the audio track of a media file to its own file (mp3, aac, wav, " +
        "or copy). Returns the output path.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      requireFfmpeg();
      requireInput(args.input);
      const format = args.format as AudioFormat;
      // One probe (#489): every format needs an audio stream, and copy's
      // codec picks the container.
      const info = await probeMedia(args.input);
      requireAudio(info, args.input);
      const ext = format === "copy" ? copyAudioExtension(info.audioCodec) : EXTENSION[format];
      // A caller's name must fit what the codec can be written to; ffmpeg picks
      // the muxer from it (#640). Matroska audio takes any codec.
      const allowed = [...new Set([`.${ext}`, ...(format === "aac" ? [".aac", ".mp4"] : []), ...(ext === "ogg" ? [".opus", ".oga"] : []), ".mka"])];
      const what = format === "copy" ? `format copy of ${info.audioCodec ?? "this"} audio` : `format ${format}`;
      const output = editOutput(args.output, "audio", `.${ext}`, {
        overwrite: args.overwrite,
        anyContainer: true,
        exts: { allowed, format: what },
      });
      await runEditJob(buildExtractAudioArgs(args.input, output, format), { output, durationSec: info.durationSec, extra });
      return okResponse({
        outputPath: output,
        format,
        ...(format === "copy" ? { sourceAudioCodec: info.audioCodec } : {}),
      });
    },
  );
}
