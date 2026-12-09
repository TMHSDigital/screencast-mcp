import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField } from "../utils/editTool.js";
import { errorMessage, errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { probeDuration, requireFfmpeg } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildClipArgs, trimSpan } from "../utils/media.js";
import { editOutputExt, assertEditContainer } from "../utils/container.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  segments: z
    .array(
      z.object({
        start: z.number().nonnegative(),
        end: z.number().positive(),
      }),
    )
    .min(1)
    .describe("{start, end} segments in seconds; each becomes its own file."),
  output: z
    .string()
    .optional()
    .describe("Optional output path. Only honored for a single segment; multi-segment output lands under SCREENCAST_HOME/edits."),
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "clip",
    {
      title: "Extract Clips",
      description:
        "Extract several frame-exact segments, each to its own file. For one segment, trim does the same.",
      inputSchema,
      outputSchema: looseOutput({ outputPath: z.string(), outputs: z.array(z.string()), count: z.number().int() }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        requireInput(args.input);
        assertEditContainer(args.output);
        const ext = editOutputExt(args.input);
        const single = args.segments.length === 1;
        // Every segment against the video's length before any is written, as
        // trim checks its one (#360, #489): a start past the end is refused,
        // an end past it clamped.
        const length = await probeDuration(args.input);
        const spans = args.segments.map((seg, i) => {
          try {
            return trimSpan(seg, length);
          } catch (err) {
            throw new ScreencastError(`segment ${i + 1}: ${errorMessage(err).replace(/^trim /, "")}`);
          }
        });
        const outputs: string[] = [];
        for (const [i, seg] of spans.entries()) {
          // output names the clip only when there is one; checked above.
          const output = editOutput(single ? args.output : undefined, "clip", `-${String(i).padStart(2, "0")}${ext}`, {
            overwrite: args.overwrite,
          });
          try {
            await runEditJob(buildClipArgs(args.input, output, seg), { output, durationSec: seg.end - seg.start, extra });
          } catch (err) {
            if (outputs.length === 0) throw err;
            throw new ScreencastError(`segment ${i + 1} failed: ${errorMessage(err)} The ${outputs.length} clip(s) before it were written: ${outputs.join(", ")}`);
          }
          outputs.push(output);
        }
        // outputPath (the first clip) as other tools name their file (#489).
        // output names a single clip; several get their own names (#489).
        const warnings = !single && args.output ? [`output names a single clip; the ${outputs.length} clips were named under edits/ instead.`] : [];
        return okResponse({ outputPath: outputs[0], outputs, count: outputs.length, ...(warnings.length > 0 && { warnings }) });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
