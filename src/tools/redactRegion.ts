import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildRedactArgs, redactRegionSchema, REDACT_STYLES, type RedactRegion } from "../utils/redact.js";
import { stillEdit } from "../utils/container.js";
import { trackRegions } from "../utils/track.js";

const inputSchema = {
  input: z.string().min(1).describe("Path to the source video or image (png/jpg; time ranges are ignored for an image)."),
  regions: z
    .array(redactRegionSchema)
    .min(1)
    .describe("Pixel rectangles (x, y, width, height), each optionally limited to start..end seconds."),
  style: z
    .enum(REDACT_STYLES)
    .optional()
    .describe("box (default): irreversible fill; blur/pixelate are partially recoverable."),
  pad: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Grow each region by this many px (default 0)."),
  color: z.string().optional().describe("Box fill color (default black)."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "redact_region",
    {
      title: "Redact Regions",
      description:
        "Cover given rectangles in a video or screenshot (e.g. secrets on screen). Not automatic detection: find " +
        "them with find_text redact: true. Off-frame regions are rejected.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        requireInput(args.input);
        const { width, height, durationSec } = await probeMedia(args.input);
        // A png/jpg input is redacted as one image (#319).
        const { still, ext } = stillEdit(args.input, args.output);
        const output = editOutput(args.output, "redact", ext, { overwrite: args.overwrite, anyContainer: true });
        // Tracked regions follow their content (#427); a still has nothing to follow.
        let regions: RedactRegion[] = args.regions;
        let tracked = 0;
        if (!still && args.regions.some((r) => r.track)) {
          // A region asked to follow its content is not left in place
          // silently: without the frame size it cannot be tracked (#489).
          if (!width || !height) throw new ScreencastError(`Could not read the frame size of ${args.input} to track the regions. Leave track off, or check the file.`);
          const paths = await trackRegions(args.input, args.regions, { width, height, durationSec }, extra.signal);
          regions = args.regions.map((r, i) => (paths[i] ? { ...r, path: paths[i]! } : r));
          tracked = paths.filter(Boolean).length;
        }
        const ffArgs = buildRedactArgs(
          args.input,
          output,
          regions,
          {
            style: args.style,
            pad: args.pad,
            color: args.color,
          },
          { width, height },
          still,
        );
        await runEditJob(ffArgs, { output, durationSec: still ? null : durationSec, extra });
        return okResponse({
          outputPath: output,
          regions: args.regions.length,
          ...(tracked > 0 && { tracked }),
          style: args.style ?? "box",
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
