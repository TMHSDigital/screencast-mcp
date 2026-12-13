import { z } from "zod";
import { rmSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireInput } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { READ_ONLY, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, runCapture, runFfmpeg, runFfmpegBuffer, probeMedia } from "../utils/ffmpeg.js";
import {
  detectionSize,
  diffFrames,
  buildRawFrameArgs,
  buildSsimArgs,
  buildHighlightArgs,
  parseSsim,
  DEFAULT_PIXEL_THRESHOLD,
} from "../utils/diff.js";
import { stamp, rand } from "../utils/paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInlineImages, DEFAULT_MAX_IMAGE_WIDTH } from "../utils/images.js";
import { idleOptionFields } from "../utils/idle.js";
import { markersOrChapters, markerTime } from "../utils/chapters.js";
import { frameAt } from "../utils/media.js";

const inputSchema = {
  a: z.string().min(1).describe("Before image or video."),
  b: z.string().min(1).optional().describe("After image or video (default a); scaled to a's size."),
  aAt: z.union([z.number().nonnegative(), z.string().min(1)]).optional().describe("Video: seconds or a marker label for a (default 0)."),
  bAt: z.union([z.number().nonnegative(), z.string().min(1)]).optional().describe("Video: the same for b."),
  pixelThreshold: z
    .number()
    .min(0)
    .max(255)
    .optional()
    .describe(
      `Mean 0-255 difference for a ~32x32 cell to count as changed (default ${DEFAULT_PIXEL_THRESHOLD}).`,
    ),
  returnImage: z
    .boolean()
    .optional()
    .describe("Return b inline with changes outlined (default true)."),
  ignoreRegions: idleOptionFields.ignoreRegions.describe("Rects in b's pixels (a clock) to leave out."),
};

/** The second to look at in a video: a number, or a marker's time; kept on
 * the last frame. Undefined for an image or no moment given (#561). */
async function momentSec(
  path: string,
  info: Awaited<ReturnType<typeof probeMedia>>,
  at: number | string | undefined,
  signal: AbortSignal,
): Promise<number | undefined> {
  if (at === undefined) return undefined;
  const t = typeof at === "number" ? at : markerTime((await markersOrChapters(path, signal)).markers, at);
  const length = info.videoDurationSec ?? info.durationSec;
  if (length !== null && t >= length) throw new ScreencastError(`${t}s is past the end of ${path} (${length}s).`);
  return frameAt(t, info);
}

export function register(server: McpServer): void {
  server.registerTool(
    "screen_diff",
    {
      title: "Screen Diff",
      description:
        "Compare two screenshots or frames: SSIM score, changed share, and changed boxes in b's " +
        "pixels, to check a UI change happened only where expected.",
      inputSchema,
      outputSchema: looseOutput({
        identical: z.boolean(),
        ssim: z.number().nullable(),
        meanDiff: z.number(),
        changedFraction: z.number(),
        regions: z.array(z.unknown()),
      }),
      annotations: READ_ONLY,
    },
    async (given, extra) => {
      requireFfmpeg();
      // Two moments of one video (#561): b defaults to a.
      const args = { ...given, b: given.b ?? given.a };
      if (args.b === args.a && args.aAt === undefined && args.bAt === undefined) {
        throw new ScreencastError("a and b are the same file: give aAt and/or bAt to compare two moments of it.");
      }
      for (const f of [args.a, args.b]) {
        requireInput(f);
      }
      const [ia, ib] = await Promise.all([probeMedia(args.a), probeMedia(args.b)]);
      if (!ia.width || !ia.height) throw new ScreencastError(`Could not read the size of ${args.a}.`);
      const size = detectionSize(ia.width, ia.height);
      const aAt = await momentSec(args.a, ia, args.aAt, extra.signal);
      const bAt = await momentSec(args.b, ib, args.bAt, extra.signal);
      const [ra, rb, ssimRun] = await Promise.all([
        runFfmpegBuffer(buildRawFrameArgs(args.a, size, aAt), 30_000, { signal: extra.signal }),
        runFfmpegBuffer(buildRawFrameArgs(args.b, size, bAt), 30_000, { signal: extra.signal }),
        runCapture(requireFfmpeg().ffmpeg, buildSsimArgs(args.a, args.b, size, aAt, bAt), 30_000, { signal: extra.signal }),
      ]);
      // Map boxes onto b's own pixels so they can be drawn on (and clicked in)
      // b, per axis: b was stretched to a's aspect ratio (#211).
      const diff = diffFrames(ra, rb, size.width, size.height, {
        scaleX: (ib.width ?? ia.width) / size.width,
        scaleY: (ib.height ?? ia.height) / size.height,
        pixelThreshold: args.pixelThreshold,
        ...(args.ignoreRegions?.length ? { ignore: args.ignoreRegions } : {}),
      });

      const images = [];
      if (args.returnImage !== false) {
        // Only returned inline, so it is not left on disk (#209).
        const highlighted = join(tmpdir(), `screencast-diff-${stamp()}-${rand()}.png`);
        try {
          await runFfmpeg(buildHighlightArgs(args.b, diff.regions, highlighted, bAt), 30_000, { signal: extra.signal });
          images.push(...(await encodeInlineImages([highlighted], DEFAULT_MAX_IMAGE_WIDTH, 1)).images);
        } finally {
          rmSync(highlighted, { force: true });
        }
      }
      return okResponse(
        {
          identical: diff.regions.length === 0,
          ssim: parseSsim(ssimRun.stderr),
          meanDiff: Number(diff.meanDiff.toFixed(4)),
          changedFraction: Number(diff.changedFraction.toFixed(4)),
          regions: diff.regions,
          ...(aAt !== undefined || bAt !== undefined ? { aAt: aAt ?? 0, bAt: bAt ?? 0 } : {}),
          ...(ib.width !== ia.width || ib.height !== ia.height
            ? { note: `b (${ib.width}x${ib.height}) was compared at a's size (${ia.width}x${ia.height}).` }
            : {}),
        },
        images,
      );
    },
  );
}
