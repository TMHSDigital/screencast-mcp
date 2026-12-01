import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg } from "../utils/ffmpeg.js";
import { DEFAULT_ANIM_FPS, DEFAULT_ANIM_WIDTH, DEFAULT_MAX_BYTES, type AnimFormat } from "../utils/anim.js";
import { exportAnimation } from "../utils/animExport.js";
import { markerSpan } from "../utils/chapters.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  format: z
    .enum(["gif", "webp"])
    .optional()
    .describe("gif (default) or webp (usually much smaller)."),
  maxBytes: z
    .number()
    .int()
    .min(10_000)
    .optional()
    .describe(
      `Size budget in bytes (default ${DEFAULT_MAX_BYTES}, under GitHub's 10 MB image limit).`,
    ),
  fps: z.number().positive().max(30).optional().describe(`Starting frame rate (default ${DEFAULT_ANIM_FPS}).`),
  width: z
    .number()
    .int()
    .min(64)
    .max(1920)
    .optional()
    .describe(`Starting width in px (default ${DEFAULT_ANIM_WIDTH}).`),
  start: z.number().nonnegative().optional().describe("Start second."),
  duration: z.number().positive().optional().describe("Seconds to export (default: to the end)."),
  startMarker: z.string().min(1).optional().describe("Or a marker label."),
  endMarker: z.string().min(1).optional().describe("Or a marker label."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "export_gif",
    {
      title: "Export GIF or WebP",
      description:
        "Export an animated GIF or WebP that fits a size budget (for PRs, issues, READMEs), stepping " +
        "fps, width, and quality down until it fits.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        requireInput(args.input);
        const format: AnimFormat = args.format ?? "gif";
        const maxBytes = args.maxBytes ?? DEFAULT_MAX_BYTES;
        const output = editOutput(args.output, "anim", `.${format}`, { overwrite: args.overwrite, anyContainer: true });
        const marked = await markerSpan(args.input, args, extra.signal);
        const start = marked.start;
        const duration = marked.end !== undefined ? marked.end - (start ?? 0) : args.duration;
        return okResponse(
          await exportAnimation(
            args.input,
            output,
            { format, maxBytes, fps: args.fps, width: args.width, start, duration },
            extra,
          ),
        );
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
