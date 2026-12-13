import { z } from "zod";
import { extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg } from "../utils/ffmpeg.js";
import { runEditJob, probeDuration } from "../utils/jobs.js";
import { buildTrimArgs, trimSpan } from "../utils/media.js";
import { editOutputExt } from "../utils/container.js";
import { markerSpan } from "../utils/chapters.js";
import { trimFields } from "../utils/stepFields.js";
import { carrySidecars } from "../utils/sidecarRetime.js";
import { probeMedia } from "../utils/ffmpeg.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  start: trimFields.start.optional().describe("Start time in seconds (default 0)."),
  end: trimFields.end.describe("End time in seconds. Use end OR duration."),
  duration: trimFields.duration.describe("Clip length in seconds. Use end OR duration."),
  startMarker: z.string().min(1).optional().describe("Or a marker label."),
  endMarker: z.string().min(1).optional().describe("Or a marker label."),
  exact: z
    .boolean()
    .optional()
    .describe(
      "Re-encode for a frame-exact cut with the removed content really gone (default true). false = fast " +
        "stream copy that snaps to a keyframe and keeps hidden earlier frames; never use it to remove secrets.",
    ),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "trim",
    {
      title: "Trim Video",
      description:
        "Cut a video down to one sub-clip by start + (end or duration), or between markers. For several segments use clip; " +
        "to combine with other edits use pipeline.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      requireFfmpeg();
      requireInput(args.input);
      // A stream copy keeps the input's container; a re-encode needs one that
      // holds libx264/AAC.
      const ext = args.exact === false ? extname(args.input) || ".mp4" : editOutputExt(args.input);
      const output = editOutput(args.output, "trim", ext, { overwrite: args.overwrite, anyContainer: args.exact === false });
      // The video's length: a start past it is refused and the end is
      // clamped to it, as a pipeline trim step does (#360).
      const length = await probeDuration(args.input);
      const marked = await markerSpan(args.input, args, extra.signal);
      // No start and no startMarker means from the beginning, as export_gif
      // and bug_report read it (#641).
      const span = trimSpan({ start: marked.start ?? 0, end: marked.end, duration: args.duration }, length);
      const ffArgs = buildTrimArgs(args.input, output, { ...span, exact: args.exact });
      // Length of the trimmed clip, which sizes the job's timeout and progress.
      await runEditJob(ffArgs, { output, durationSec: span.end - span.start, extra });
      // The recording's events, logs, perf and markers, on the clip's clock (#577).
      const info = await probeMedia(output).catch(() => null);
      const carried = carrySidecars(args.input, output, [{ op: "trim", start: span.start, end: span.end }], {
        width: info?.width ?? null,
        height: info?.height ?? null,
        durationSec: info?.durationSec ?? span.end - span.start,
      });
      return okResponse({ outputPath: output, ...carried });
    },
  );
}
