import { z } from "zod";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField, withWorkDir } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia, runFfmpeg } from "../utils/ffmpeg.js";
import { runAuxJob, runEditJob, probeDuration, jobTimeoutMs } from "../utils/jobs.js";
import { buildConvertArgs, buildConvertPaletteArgs, type ConvertFormat } from "../utils/media.js";
import { defaultContainer, exportArgs, exportSchema, firstPassArgs, resolveExportEncoder } from "../utils/export.js";

const inputSchema = {
  input: z.string().min(1).describe("Path to the source media."),
  format: z
    .enum(["mp4", "gif", "webm"])
    .optional()
    .describe("mp4 (H.264), webm (VP9), or gif (palette). Or give encode instead."),
  fps: z.number().positive().optional().describe("gif only: fps (default 12)."),
  width: z.number().positive().optional().describe("gif only: width in px (default 720)."),
  encode: exportSchema.optional(),
  output: editOutputField,
  overwrite: overwriteField,
};

/** The names each format or container can be written under; ffmpeg picks the
 * muxer from the extension (#640). */
const OUTPUT_EXTS: Record<string, string[]> = {
  mp4: [".mp4", ".m4v", ".mov"],
  mov: [".mov", ".mp4", ".m4v"],
  webm: [".webm", ".mkv"],
  mkv: [".mkv"],
  gif: [".gif"],
};

export function register(server: McpServer): void {
  server.registerTool(
    "convert",
    {
      title: "Convert Format",
      description:
        "Convert media to mp4, webm, or gif, or re-encode with encode (HEVC, AV1, ProRes, a size target, a GPU encoder). " +
        "For a size-bounded GIF/WebP prefer export_gif.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      requireFfmpeg();
      requireInput(args.input);
      // Say which mistake it is: neither given, or both (#489).
      if (!args.format === !args.encode) throw new ScreencastError(args.format ? "Give format or encode, not both." : "Give format or encode.");
      // fps and width shape a GIF only; say so rather than ignore them (#489).
      const ignored = args.format !== "gif" && (args.fps !== undefined || args.width !== undefined)
        ? [`fps and width apply to format gif only; ${args.encode ? "encode" : `format ${args.format}`} ignored them.`]
        : [];
      if (args.encode) {
        // Codec, rate control and container (#428).
        const spec = args.encode;
        const info = await probeMedia(args.input);
        const pick = await resolveExportEncoder(spec);
        const container = spec.container ?? defaultContainer(spec.codec ?? "h264");
        const output = editOutput(args.output, "convert", `.${container}`, {
          overwrite: args.overwrite,
          anyContainer: true,
          exts: { allowed: OUTPUT_EXTS[container] ?? [`.${container}`], format: `container ${container}` },
        });
        // A two-pass encode keeps its pass log in a private folder (#500).
        return await withWorkDir("convert", async (work) => {
          const ex = exportArgs(spec, pick.encoder, "standard", info.durationSec, info.audioCodec !== null, join(work, "pass"));
          const ffArgs = [
            "-y", "-i", args.input, "-map", "0:v:0", ...(info.audioCodec !== null ? ["-map", "0:a:0"] : []),
            // 4:2:0 encoders refuse an odd width or height (#455).
            ...((info.width ?? 0) % 2 || (info.height ?? 0) % 2 ? ["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2"] : []),
            ...ex.video, ...(ex.twoPass ? ["-pass", "2"] : []), ...ex.audio, ...(ex.faststart ? ["-movflags", "+faststart"] : []),
            output,
          ];
          if (ex.twoPass) await runFfmpeg(firstPassArgs(ffArgs, output), jobTimeoutMs(info.durationSec), { signal: extra.signal });
          await runEditJob(ffArgs, { output, durationSec: info.durationSec, extra });
          const warnings = [...(pick.note ? [pick.note] : []), ...ignored];
          return okResponse({ outputPath: output, encode: ex.summary, ...(warnings.length > 0 && { warnings }) });
        });
      }
      const format = args.format as ConvertFormat;
      const output = editOutput(args.output, "convert", `.${format}`, {
        overwrite: args.overwrite,
        anyContainer: true,
        exts: { allowed: OUTPUT_EXTS[format] ?? [`.${format}`], format: `format ${format}` },
      });
      const durationSec = await probeDuration(args.input);
      const encode = async (palette?: string) => {
        const ffArgs = buildConvertArgs(args.input, output, format, {
          fps: args.fps,
          width: args.width,
          palette,
        });
        await runEditJob(ffArgs, { output, durationSec, extra, ...(palette ? { span: [0.35, 1] as const } : {}) });
        return okResponse({ outputPath: output, format, ...(ignored.length > 0 && { warnings: ignored }) });
      };
      if (format !== "gif") return await encode();
      // A GIF builds its palette in a first pass (#473), in a private folder.
      return await withWorkDir("convert", async (work) => {
        const palette = join(work, "palette.png");
        await runAuxJob(buildConvertPaletteArgs(args.input, palette, { fps: args.fps, width: args.width }), { durationSec, extra, span: [0, 0.35] });
        return await encode(palette);
      });
    },
  );
}
