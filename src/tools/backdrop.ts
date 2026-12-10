import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, editOutputField, requireInput, overwriteField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildBackdropArgs, type BackdropOptions, backdropOptionsSchema } from "../utils/backdrop.js";
import { stillEdit } from "../utils/container.js";

const o = backdropOptionsSchema;

const inputSchema = {
  input: z.string().min(1).describe("Path to the source video or image (png/jpg/webp)."),
  preset: o.preset.describe("Gradient: desktop (default, dark slate), rec (red), amber, light."),
  colors: o.colors.describe("Instead: 1 color = solid, 2-4 = diagonal gradient."),
  image: o.image.describe("Instead: a wallpaper image, scaled to cover."),
  padding: o.padding.describe("px around the content (default 6% of the longer side)."),
  radius: o.radius.describe("Corner radius px (default ~1.2% of the longer side; 0 = square)."),
  shadow: o.shadow.describe("Shadow blur px (default ~2.5%; 0 = none)."),
  shadowOpacity: o.shadowOpacity.describe("Default 0.5."),
  aspect: o.aspect.describe("Output on this aspect's canvas (1920x1080, ...), content scaled to fit."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "backdrop",
    {
      title: "Add Backdrop",
      description:
        "Frame a video or screenshot on a gradient, color, or wallpaper with padding, rounded corners, " +
        "and a drop shadow, optionally on a 16:9/1:1/9:16/4:5 canvas.",
      inputSchema,
      outputSchema: looseOutput({ outputPath: z.string(), width: z.number().int(), height: z.number().int() }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        requireInput(args.input);
        if (args.image) requireInput(args.image, "Background image");
        // An image input writes an image (#319), by the rule callout and
        // redact_region use, into the same folder as theirs (#501).
        const { still, ext } = stillEdit(args.input, args.output);
        const info = await probeMedia(args.input);
        if (!info.width || !info.height) throw new ScreencastError(`Could not read the size of ${args.input}.`);
        const output = editOutput(args.output, "backdrop", ext, { overwrite: args.overwrite, anyContainer: true });
        const opts: BackdropOptions = {
          preset: args.preset,
          colors: args.colors,
          image: args.image,
          padding: args.padding,
          radius: args.radius,
          shadow: args.shadow,
          shadowOpacity: args.shadowOpacity,
          aspect: args.aspect,
        };
        const { args: ffArgs, layout } = buildBackdropArgs(args.input, output, opts, { width: info.width, height: info.height }, still);
        await runEditJob(ffArgs, { output, durationSec: still ? null : info.durationSec, extra });
        return okResponse({
          outputPath: output,
          width: layout.canvasW,
          height: layout.canvasH,
          content: { x: layout.x, y: layout.y, width: layout.contentW, height: layout.contentH },
          padding: layout.padding,
          radius: layout.radius,
          shadow: layout.shadow,
          background: args.image ? "image" : args.colors ? "colors" : (args.preset ?? "desktop"),
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
