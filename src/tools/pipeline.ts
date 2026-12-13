import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okResponse } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { MAX_PIPELINE_STEPS } from "../utils/pipeline.js";
import { pipelineStepSchema } from "../utils/pipelineStep.js";
import { RECIPES } from "../utils/recipes.js";
import { overwriteField, editOutputField } from "../utils/editTool.js";
import { exportSchema } from "../utils/export.js";
import { executePipeline } from "../utils/pipelineExec.js";
import { RETARGET_MODES } from "../utils/editSpec.js";
import { extraExportSchema } from "../utils/extraExports.js";

const inputSchema = {
  input: z.string().min(1).optional().describe("Source video path."),
  fromEdit: z.string().min(1).optional().describe("Re-render an .edit.json; steps replace same-op steps."),
  retarget: z.enum(RETARGET_MODES).optional().describe("Use fromEdit on a new input; style drops timed steps."),
  steps: z
    .array(pipelineStepSchema)
    .max(MAX_PIPELINE_STEPS)
    .optional()
    .describe(
      "Edits in order, each { op, ...its tool's options }; export_preset/export_gif only last. Times " +
        "and pixels are relative to the video as it is at that step (after earlier trims, speed, crops). " +
        "zoom follow:\"clicks\" plans from the event log; burn_subtitles takes subtitles or transcribe:true.",
    ),
  recipe: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      `Polish preset expanded to steps (see dryRun): ${RECIPES[0]} = cut_idle, click zoom, GIF <=10 MB; tutorial = ` +
        "+ audio, captions, 1080p mp4; social_reel = 9:16, big captions; or a saved one (SCREENCAST_HOME/recipes/<name>.json, " +
        "screencast://recipes). Given steps replace its same-op step; trim, redact, crop, cursor and an overlay that avoids clicks go first (source pixels and time).",
    ),
  quality: z.enum(["draft", "standard", "high"]).optional().describe("Encoder preset for an mp4 result (default standard)."),
  dryRun: z.boolean().optional().describe("Return the plan (ffmpeg command, output size) without running it."),
  output: editOutputField,
  overwrite: overwriteField,
  chapters: z
    .boolean()
    .optional()
    .describe("Keep the input's markers as chapters, re-timed through trims and speed."),
  encode: exportSchema.optional(),
  exports: z.array(extraExportSchema).min(1).max(5).optional().describe("More deliverables from the same render: export_gif or export_preset items, each with its own output."),
  preview: z
    .union([z.boolean(), z.literal("frames")])
    .optional()
    .describe("A quick 480p/15fps draft render instead (no exports); frames: plus a sheet of the frames where edits happen."),
  previewRange: z.object({ start: z.number().nonnegative(), end: z.number().positive() }).optional(),
};

export function register(server: McpServer): void {
  server.registerTool(
    "pipeline",
    {
      title: "Edit Pipeline",
      description:
        "Run several edits (trim, cut, crop, scale, speed, cut_idle, redact, callout, keystroke_overlay, cursor, reframe, zoom, backdrop, " +
        "audio, narrate, burn_subtitles, title_card, music, fade, freeze, reverse, color, transform, enhance, fps, overlay, text, then optionally export_preset or export_gif) in one ffmpeg pass: one re-encode, no " +
        "intermediate files. Prefer it over chaining edit tools; a recipe does the usual polish in one call.",
      inputSchema,
      outputSchema: looseOutput({
        processes: z.number().int(),
        steps: z.array(z.string()),
        // Declared because `screencast-mcp record --redact-secrets` reads them (#576).
        outputPath: z.string().optional(),
        secretsFound: z.number().int().optional(),
      }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      const r = await executePipeline(args, extra);
      return okResponse(r.value, r.images);
    },
  );
}
