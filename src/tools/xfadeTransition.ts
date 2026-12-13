import { z } from "zod";
import { aliased } from "../utils/aliases.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildXfadeArgs, clipLength, DEFAULT_TRANSITION_DUR } from "../utils/produce.js";

const inputSchema = {
  inputA: z.string().min(1).describe("Outgoing video."),
  inputB: z.string().min(1).describe("Incoming video."),
  transition: z
    .string()
    .optional()
    .describe("xfade name (default fade): fade, wipeleft, slideup, circleopen, dissolve, ..."),
  transitionSec: z.number().positive().optional().describe(`Transition seconds (default ${DEFAULT_TRANSITION_DUR}).`),
  duration: z.number().positive().optional().describe("Deprecated: use transitionSec."),
  width: z.number().int().positive().optional().describe("Output width (default: the first video's)."),
  height: z.number().int().positive().optional().describe("Output height (default: the first video's)."),
  fps: z.number().int().positive().optional().describe("Output fps (default: the first video's)."),
  output: editOutputField,
  overwrite: overwriteField,
};

/** H.264 with yuv420p needs even sizes: round down, at least 2. */
const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);

export function register(server: McpServer): void {
  server.registerTool(
    "xfade_transition",
    {
      title: "Crossfade Transition",
      description:
        "Join two videos with an xfade transition (audio crossfaded) at the first one's size and fps; they need not match in size, " +
        "fps, or audio. For more clips use assemble_highlights.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      // duration is the old name of transitionSec (#583).
      const seconds = aliased<number>(args, "transitionSec", "duration");
      requireFfmpeg();
      for (const f of [args.inputA, args.inputB]) {
        requireInput(f);
      }
      const [a, b] = await Promise.all([probeMedia(args.inputA), probeMedia(args.inputB)]);
      const durA = clipLength(a);
      const durB = clipLength(b);
      if (durA === null || durB === null) {
        throw new ScreencastError(`Could not read duration of ${durA === null ? args.inputA : args.inputB}.`);
      }
      const clipHasAudio: [boolean, boolean] = [a.audioCodec !== null, b.audioCodec !== null];
      const hasAudio = clipHasAudio[0] || clipHasAudio[1];
      const output = editOutput(args.output, "xfade", ".mp4", { overwrite: args.overwrite });
      const ffArgs = buildXfadeArgs(
        args.inputA,
        args.inputB,
        [durA, durB],
        output,
        {
          transition: args.transition,
          duration: seconds.value,
          // The first clip's frame, as concat keeps it, not a fixed 1080p30 (#616).
          ...(args.width ?? a.width ? { width: args.width ?? even(a.width!) } : {}),
          ...(args.height ?? a.height ? { height: args.height ?? even(a.height!) } : {}),
          ...(args.fps ?? a.fps ? { fps: args.fps ?? Math.max(1, Math.round(a.fps!)) } : {}),
        },
        clipHasAudio,
      );
      await runEditJob(ffArgs, { output, durationSec: durA + durB, extra });
      return okResponse({ outputPath: output, audio: hasAudio, ...(seconds.warning ? { warnings: [seconds.warning] } : {}) });
    },
  );
}
