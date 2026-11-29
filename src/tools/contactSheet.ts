import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireInput, overwriteField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, runFfmpeg, runCapture, probeMedia } from "../utils/ffmpeg.js";
import { jobTimeoutMs } from "../utils/jobs.js";
import {
  buildSceneScanArgs,
  lookWindow,
  parseSceneScan,
  pickSceneFrames,
  DEFAULT_SCENE_THRESHOLD,
} from "../utils/media.js";
import {
  evenTimes,
  buildPosterArgs,
  DEFAULT_SHEET_COUNT,
  MAX_SHEET_COUNT,
  DEFAULT_TILE_WIDTH,
  renderContactSheet,
} from "../utils/sheet.js";
import { resolveOutput, subdir, stamp, rand } from "../utils/paths.js";
import { encodeInlineImages, DEFAULT_MAX_IMAGE_WIDTH } from "../utils/images.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  count: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHEET_COUNT)
    .optional()
    .describe(`Frames to tile (default ${DEFAULT_SHEET_COUNT}).`),
  mode: z
    .enum(["even", "scenes"])
    .optional()
    .describe("even (default) or scenes (strongest changes; static stretches take no tiles)."),
  sceneThreshold: z
    .number()
    .gt(0)
    .lt(1)
    .optional()
    .describe(`Mode scenes: change needed, 0-1 (default ${DEFAULT_SCENE_THRESHOLD}).`),
  start: z.number().nonnegative().optional().describe("From this second (e.g. a search_recording hit)."),
  end: z.number().positive().optional().describe("Up to this second."),
  columns: z.number().int().min(1).max(12).optional().describe("Tiles per row (default: roughly square)."),
  tileWidth: z
    .number()
    .int()
    .min(64)
    .max(1920)
    .optional()
    .describe(`Tile width in px (default ${DEFAULT_TILE_WIDTH}).`),
  poster: z
    .boolean()
    .optional()
    .describe("Write one representative poster frame instead of a sheet."),
  output: z.string().optional().describe("Optional output .png path. Defaults under SCREENCAST_HOME/frames."),
  overwrite: overwriteField,
  returnImage: z
    .boolean()
    .optional()
    .describe("Return the sheet inline (default true)."),
  maxImageWidth: z
    .number()
    .int()
    .min(16)
    .optional()
    .describe(`Max inline image width (default ${DEFAULT_MAX_IMAGE_WIDTH}).`),
};

export function register(server: McpServer): void {
  server.registerTool(
    "contact_sheet",
    {
      title: "Contact Sheet",
      description:
        "Tile timestamped frames of a video into one image to see a whole recording at a glance " +
        "(the cheapest first look).",
      inputSchema,
      outputSchema: looseOutput({ outputPath: z.string(), inlineImages: z.number().int() }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        const { ffmpeg } = requireFfmpeg();
        requireInput(args.input);
        const { durationSec } = await probeMedia(args.input);
        if (durationSec === null) throw new ScreencastError(`Could not read duration of ${args.input}.`);
        const kind = args.poster ? "poster" : "sheet";
        const output = resolveOutput(
          args.output,
          subdir("frames"),
          `${kind}-${stamp()}-${rand()}.png`,
          args.overwrite,
        );
        const tileWidth = args.tileWidth ?? DEFAULT_TILE_WIDTH;

        let result: Record<string, unknown>;
        if (args.poster) {
          await runFfmpeg(buildPosterArgs(args.input, durationSec, output, Math.max(tileWidth, 1280)), jobTimeoutMs(durationSec), {
            signal: extra.signal,
          });
          result = { outputPath: output, poster: true };
        } else {
          const count = args.count ?? DEFAULT_SHEET_COUNT;
          // A window (#399) keeps the tiles inside start-end, on the source clock.
          const win = lookWindow(args.start, args.end, durationSec);
          const offset = win?.start ?? 0;
          const at = (t: number) => Math.round((t + offset) * 1000) / 1000;
          let times: number[];
          if (args.mode === "scenes") {
            const scan = await runCapture(
              ffmpeg,
              buildSceneScanArgs(args.input, args.sceneThreshold ?? DEFAULT_SCENE_THRESHOLD, win ?? undefined),
              jobTimeoutMs(durationSec),
              { signal: extra.signal },
            );
            if (scan.code !== 0) {
              throw new ScreencastError(`Scene scan failed (exit ${scan.code}): ${scan.stderr.trim().slice(-400)}`);
            }
            times = pickSceneFrames(parseSceneScan(scan.stdout), count).map(at);
          } else {
            times = evenTimes(win?.duration ?? durationSec, count).map(at);
          }
          const grid = await renderContactSheet(args.input, times, output, { tileWidth, columns: args.columns }, extra.signal);
          result = {
            outputPath: output,
            mode: args.mode ?? "even",
            frameTimes: times,
            ...(win ? { window: { start: win.start, end: win.end } } : {}),
            columns: grid.columns,
            rows: grid.rows,
          };
        }

        const images =
          args.returnImage === false
            ? []
            : (await encodeInlineImages([output], args.maxImageWidth ?? DEFAULT_MAX_IMAGE_WIDTH, 1)).images;
        return okResponse({ ...result, inlineImages: images.length }, images);
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
