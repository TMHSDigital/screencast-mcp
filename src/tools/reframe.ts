import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg } from "../utils/ffmpeg.js";
import { runEditJob, probeDuration } from "../utils/jobs.js";
import { buildReframeArgs, type ReframeFit } from "../utils/produce.js";
import { reframeFields } from "../utils/stepFields.js";
import { editOutputExt } from "../utils/container.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  aspect: reframeFields.aspect.describe("Target aspect ratio."),
  fit: reframeFields.fit.describe("pad (default): letterbox, nothing lost. crop: fill and center-crop."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "reframe",
    {
      title: "Reframe Aspect Ratio",
      description:
        "Re-aspect a video to 16:9, 9:16, 1:1, or 4:5 by padding or cropping.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        requireInput(args.input);
        const ext = editOutputExt(args.input);
        const output = editOutput(args.output, "reframe", ext, { overwrite: args.overwrite });
        const ffArgs = buildReframeArgs(
          args.input,
          output,
          args.aspect,
          (args.fit as ReframeFit | undefined) ?? "pad",
        );
        await runEditJob(ffArgs, { output, durationSec: await probeDuration(args.input), extra });
        return okResponse({ outputPath: output, aspect: args.aspect, fit: args.fit ?? "pad" });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
