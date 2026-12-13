import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireInput, overwriteField, withWorkDir } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, runFfmpeg, runCapture, probeMedia, runFailure, runFfmpegBuffer } from "../utils/ffmpeg.js";
import { jobTimeoutMs } from "../utils/jobs.js";
import { frameAt, lookWindow } from "../utils/media.js";
import { buildSceneScanArgs, parseSceneScan, pickSceneFrames, DEFAULT_SCENE_THRESHOLD } from "../utils/sampling.js";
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
import { buildThumbnailArgs, frameScore, jpegFallbackPath, thumbnailAss, thumbnailCandidates, thumbnailSchema, SCORE_H, SCORE_W, THUMB_MAX_BYTES, THUMB_SIZES, type ThumbnailOptions } from "../utils/thumbnail.js";
import { mapPool } from "../utils/pool.js";
import { getStore } from "../context.js";
import { lookSource, LIVE_LAST_SEC } from "../utils/liveSource.js";
import { bundledFontPath } from "../utils/fonts.js";
import { dirname, join } from "node:path";
import { rmSync, statSync, writeFileSync } from "node:fs";
import type { MediaInfo } from "../utils/probe.js";
import { lookMarkerFields, lookWindowArgs } from "../utils/lookMarker.js";

/** A titled thumbnail (#429): the given second, or the best-scoring of
 * candidates across the video (or the start-end window); under 2 MB. */
async function makeThumbnail(
  input: string,
  o: ThumbnailOptions,
  info: MediaInfo,
  durationSec: number,
  args: { output?: string; overwrite?: boolean; start?: number; end?: number },
  signal: AbortSignal,
): Promise<{ outputPath: string; at: number; picked: "given" | "auto"; size: string; style: string }> {
  if (!info.width || !info.height) throw new ScreencastError(`Could not read the size of ${input}.`);
  let at = o.at;
  if (at !== undefined && at >= durationSec) throw new ScreencastError(`at ${at}s is past the end of the ${durationSec}s video.`);
  // After the last frame's start but inside the video: the last frame (#550).
  if (at !== undefined) at = frameAt(at, info);
  if (at === undefined) {
    const win = lookWindow(args.start, args.end, durationSec);
    const base = win?.start ?? 0;
    const times = thumbnailCandidates(win?.duration ?? durationSec).map((t) => Math.round((t + base) * 1000) / 1000);
    // Score the candidates a few at a time (#497): each ffmpeg run spends most
    // of its time starting up and seeking, so a serial loop idles the CPU.
    const scores = await mapPool(times, async (t) =>
      frameScore(
        await runFfmpegBuffer(
          ["-v", "error", "-ss", String(t), "-i", input, "-frames:v", "1", "-vf", `scale=${SCORE_W}:${SCORE_H},format=gray`, "-f", "rawvideo", "-"],
          30_000,
          { signal },
        ),
      ),
    );
    // The first of the best scores wins, as the serial loop picked it.
    let best = { t: times[0] ?? 0, score: -1 };
    times.forEach((t, k) => {
      const score = scores[k]!;
      if (score > best.score) best = { t, score };
    });
    at = best.t;
  }
  const [W, H] = THUMB_SIZES[o.size ?? "youtube"];
  let output = resolveOutput(args.output, subdir("frames"), `thumbnail-${stamp()}-${rand()}.png`, args.overwrite);
  await withWorkDir("thumb", async (work) => {
    const ass = thumbnailAss(o, W, H);
    const assFile = ass ? join(work, "thumb.ass") : null;
    if (ass && assFile) writeFileSync(assFile, ass);
    const fontsDir = dirname(bundledFontPath("regular"));
    const render = (out: string) =>
      runFfmpeg(buildThumbnailArgs(input, at!, out, o, { width: info.width!, height: info.height! }, assFile, fontsDir), jobTimeoutMs(durationSec), { signal });
    await render(output);
    // A detailed PNG can pass YouTube's 2 MB; a JPEG of it will not.
    const fallback = jpegFallbackPath(output);
    if (fallback && statSync(output).size > THUMB_MAX_BYTES) {
      rmSync(output, { force: true });
      // A name the caller chose gets the same existing-file check as the
      // output itself; a generated one is unique.
      const jpg = args.output ? resolveOutput(fallback, subdir("frames"), "", args.overwrite) : fallback;
      await render(jpg);
      output = jpg;
    }
  });
  return { outputPath: output, at, picked: o.at === undefined ? "auto" : "given", size: `${W}x${H}`, style: o.style ?? "bold" };
}

const inputSchema = {
  input: z.string().min(1).optional().describe("Source video path."),
  sessionId: z.string().min(1).optional().describe(`Or a session's id; a running one shows its last ${LIVE_LAST_SEC} s by default.`),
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
  ...lookMarkerFields,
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
  thumbnail: thumbnailSchema.optional(),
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
        "(the cheapest first look), or make a titled thumbnail from its best frame.",
      inputSchema,
      outputSchema: looseOutput({ outputPath: z.string(), inlineImages: z.number().int() }),
      annotations: WRITES_FILE,
    },
    async (asked, extra) => {
      const { ffmpeg } = requireFfmpeg();
      // A marker names the window instead of seconds (#590).
      const given = await lookWindowArgs(getStore(), asked, { start: "start", end: "end" }, extra.signal);
      // A running session is read from a copy of what it has written (#527).
      const src = await lookSource(getStore(), given, { whole: !!(given.poster || given.thumbnail) });
      try {
        // A poster or thumbnail picks from the whole video, so it takes no default window.
        const whole = given.poster || given.thumbnail;
        const args = { ...given, input: src.input, start: whole ? given.start : src.start, end: src.end };
        const live = src.live ? { live: src.live } : {};
        requireInput(args.input);
        const info = await probeMedia(args.input);
        // The video's own length: audio can run past the last frame (#609).
        const durationSec = info.videoDurationSec ?? info.durationSec;
        if (durationSec === null) throw new ScreencastError(`Could not read duration of ${args.input}.`);
        if (args.thumbnail) {
          const r = await makeThumbnail(args.input, args.thumbnail, info, durationSec, args, extra.signal);
          const images = args.returnImage === false ? [] : (await encodeInlineImages([r.outputPath], args.maxImageWidth ?? DEFAULT_MAX_IMAGE_WIDTH, 1)).images;
          return okResponse({ ...r, inlineImages: images.length }, images);
        }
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
          // The poster is picked from the whole video (#489).
          const ignored = (["start", "end", "count", "mode"] as const).filter((k) => args[k] !== undefined);
          result = { outputPath: output, poster: true, ...(ignored.length > 0 && { warnings: [`poster picks from the whole video; ${ignored.join(", ")} ignored.`] }) };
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
              throw runFailure("Scene scan", scan);
            }
            times = pickSceneFrames(parseSceneScan(scan.stdout), count).map(at);
          } else {
            times = evenTimes(win?.duration ?? durationSec, count).map(at);
          }
          const grid = await renderContactSheet(
            args.input,
            times,
            output,
            { tileWidth, columns: args.columns, labelOffsetSec: src.offsetSec, info, scenes: args.mode === "scenes" },
            extra.signal,
          );
          // Times on the recording's clock: a running session's copy may start later (#572).
          const rec = (t: number) => Math.round((t + src.offsetSec) * 1000) / 1000;
          result = {
            outputPath: output,
            mode: args.mode ?? "even",
            frameTimes: times.map(rec),
            ...(win ? { window: { start: rec(win.start), end: rec(win.end) } } : {}),
            columns: grid.columns,
            rows: grid.rows,
            ...(grid.missing.length > 0 && {
              warnings: [`No frame could be read at ${grid.missing.map(rec).join(", ")}s; those tiles are left out.`],
            }),
          };
        }

        const images =
          args.returnImage === false
            ? []
            : (await encodeInlineImages([output], args.maxImageWidth ?? DEFAULT_MAX_IMAGE_WIDTH, 1)).images;
        return okResponse({ ...result, ...live, inlineImages: images.length }, images);
      } finally {
        src.cleanup();
      }
    },
  );
}
