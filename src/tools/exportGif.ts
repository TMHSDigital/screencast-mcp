import { z } from "zod";
import { extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { probeMedia, requireFfmpeg } from "../utils/ffmpeg.js";
import { DEFAULT_ANIM_FPS, DEFAULT_ANIM_WIDTH, DEFAULT_MAX_BYTES, type AnimFormat } from "../utils/anim.js";
import { exportAnimation } from "../utils/animExport.js";
import { markerSpan } from "../utils/chapters.js";
import { exportGifFields } from "../utils/stepFields.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  format: exportGifFields.format.describe("gif or webp (usually much smaller). Default: the output's extension, else gif."),
  maxBytes: exportGifFields.maxBytes.describe(
      `Size budget in bytes (default ${DEFAULT_MAX_BYTES}, under GitHub's 10 MB image limit).`,
    ),
  fps: exportGifFields.fps.describe(`Starting frame rate (default ${DEFAULT_ANIM_FPS}).`),
  width: exportGifFields.width.describe(`Starting width in px (default ${DEFAULT_ANIM_WIDTH}).`),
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
      requireFfmpeg();
      requireInput(args.input);
      // Without format, an output ending in .webp asks for WebP (#640).
      const format: AnimFormat = args.format ?? (args.output && extname(args.output).toLowerCase() === ".webp" ? "webp" : "gif");
      const maxBytes = args.maxBytes ?? DEFAULT_MAX_BYTES;
      const output = editOutput(args.output, "anim", `.${format}`, {
        overwrite: args.overwrite,
        anyContainer: true,
        exts: { allowed: [`.${format}`], format: `format ${format}` },
      });
      const marked = await markerSpan(args.input, args, extra.signal);
      const start = marked.start;
      if (start !== undefined && start > 0) {
        // Past the last frame there is nothing to animate; say so instead of a palette error (#550).
        const info = await probeMedia(args.input);
        const length = info.videoDurationSec ?? info.durationSec;
        const last = length === null ? null : length - 1 / (info.fps && info.fps > 0 ? info.fps : 30);
        if (length !== null && last !== null && start > last) {
          throw new ScreencastError(`start ${start}s leaves no frame: the ${length}s video's last frame starts at ${Math.max(0, Math.floor(last * 1000) / 1000)}s.`);
        }
      }
      const duration = marked.end !== undefined ? marked.end - (start ?? 0) : args.duration;
      return okResponse(
        await exportAnimation(
          args.input,
          output,
          { format, maxBytes, fps: args.fps, width: args.width, start, duration },
          extra,
        ),
      );
    },
  );
}
