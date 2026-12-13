import { z } from "zod";
import { aliased } from "../utils/aliases.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildAssembleArgs, DEFAULT_TRANSITION_DUR, requireClipLengths } from "../utils/produce.js";

const inputSchema = {
  clips: z
    .array(z.string().min(1))
    .min(2)
    .describe("Clip paths, in order."),
  transition: z
    .string()
    .optional()
    .describe("cut (default) or an xfade name (fade, wipeleft, slideup, ...)."),
  transitionSec: z.number().positive().optional().describe(`Transition seconds (default ${DEFAULT_TRANSITION_DUR}).`),
  duration: z.number().positive().optional().describe("Deprecated: use transitionSec."),
  width: z.number().int().positive().optional().describe("Common output width (default 1920)."),
  height: z.number().int().positive().optional().describe("Common output height (default 1080)."),
  fps: z.number().int().positive().optional().describe("Common output fps (default 30)."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "assemble_highlights",
    {
      title: "Assemble Highlights",
      description:
        "Stitch clips (including title cards) into one video with cuts or xfade transitions; they " +
        "need not match in size, fps, or audio.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      // duration is the old name of transitionSec (#583).
      const seconds = aliased<number>(args, "transitionSec", "duration");
      requireFfmpeg();
      for (const f of args.clips) {
        requireInput(f);
      }
      const infos = await Promise.all(args.clips.map((c) => probeMedia(c)));
      const durations = requireClipLengths(infos, args.clips);
      const clipHasAudio = infos.map((i) => i.audioCodec !== null);
      const output = editOutput(args.output, "highlights", ".mp4", { overwrite: args.overwrite });
      const ffArgs = buildAssembleArgs(
        args.clips,
        durations,
        output,
        {
          transition: args.transition,
          duration: seconds.value,
          width: args.width,
          height: args.height,
          fps: args.fps,
        },
        clipHasAudio,
      );
      await runEditJob(ffArgs, { output, durationSec: durations.reduce((a, d) => a + d, 0) || null, extra });
      return okResponse({
        outputPath: output,
        clips: args.clips.length,
        transition: args.transition ?? "cut",
        audio: clipHasAudio.some(Boolean),
        ...(seconds.warning ? { warnings: [seconds.warning] } : {}),
      });
    },
  );
}
