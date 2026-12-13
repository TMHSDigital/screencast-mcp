import { z } from "zod";
import { join } from "node:path";
import { mkdirSync, readdirSync, existsSync, rmSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireInput } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, runFfmpeg, runCapture, probeMedia, runFailure } from "../utils/ffmpeg.js";
import { jobTimeoutMs } from "../utils/jobs.js";
import { frameAt, lookWindow, sceneGrabTime } from "../utils/media.js";
import { buildSampleByFpsArgs, pickFramePrefix, buildSampleAtTimestampArgs, planFpsSampling, buildSceneScanArgs, parseSceneScan, pickSceneFrames, DEFAULT_SCENE_THRESHOLD, type SceneChange, DEFAULT_MAX_FRAMES, MAX_FRAMES_CEILING } from "../utils/sampling.js";
import { subdir, stamp, rand, sequencePattern, resolveOutputDir } from "../utils/paths.js";
import {
  encodeInlineImages,
  clampInlineCount,
  DEFAULT_MAX_IMAGE_WIDTH,
  DEFAULT_MAX_INLINE_IMAGES,
  MAX_INLINE_IMAGES,
} from "../utils/images.js";
import { mapPool } from "../utils/pool.js";
import { getStore } from "../context.js";
import { lookSource, LIVE_LAST_SEC } from "../utils/liveSource.js";
import { SEEK_MIN_STEP_SEC, seekTimes } from "../utils/ocrScan.js";
import { lookMarkerFields, lookWindowArgs } from "../utils/lookMarker.js";

const inputSchema = {
  input: z.string().min(1).optional().describe("Path to the source video file."),
  sessionId: z.string().min(1).optional().describe(`Or a session's id; a running one shows its last ${LIVE_LAST_SEC} s by default.`),
  mode: z
    .enum(["fps", "timestamps", "scenes"])
    .optional()
    .describe(
      "scenes: only frames where the screen changed (strongest first), usually the cheapest review. " +
        "Default: fps or timestamps, whichever is given.",
    ),
  fps: z
    .number()
    .positive()
    .optional()
    .describe("Frames per second (mode fps)."),
  timestamps: z
    .array(z.number().nonnegative())
    .optional()
    .describe("Seconds to grab a frame at (mode timestamps)."),
  sceneThreshold: z
    .number()
    .gt(0)
    .lt(1)
    .optional()
    .describe(
      `Mode scenes: change needed to count, 0-1 (default ${DEFAULT_SCENE_THRESHOLD}).`,
    ),
  start: z.number().nonnegative().optional().describe("fps/scenes: from this second."),
  end: z.number().positive().optional().describe("fps/scenes: up to this second."),
  ...lookMarkerFields,
  dedupe: z
    .boolean()
    .optional()
    .describe("Mode fps: drop near-duplicate frames (default false)."),
  outputDir: z
    .string()
    .optional()
    .describe("Optional folder for the frames (a relative path resolves under SCREENCAST_HOME/frames). Defaults to SCREENCAST_HOME/frames/<id>."),
  maxFrames: z
    .number()
    .int()
    .min(1)
    .max(MAX_FRAMES_CEILING)
    .optional()
    .describe(
      `Frame cap (default ${DEFAULT_MAX_FRAMES}); fps is lowered to fit while still spanning the video.`,
    ),
  returnImages: z
    .boolean()
    .optional()
    .describe(
      "Return the first maxInlineImages frames inline (default true).",
    ),
  maxInlineImages: z
    .number()
    .int()
    .min(0)
    .max(MAX_INLINE_IMAGES)
    .optional()
    .describe(
      `Frames to embed inline (default ${DEFAULT_MAX_INLINE_IMAGES}); all are listed by path.`,
    ),
  maxImageWidth: z
    .number()
    .int()
    .min(16)
    .optional()
    .describe(`Max inline image width (default ${DEFAULT_MAX_IMAGE_WIDTH}).`),
};

export function register(server: McpServer): void {
  server.registerTool(
    "sample_frames",
    {
      title: "Sample Frames",
      description:
        "Sample PNG frames from a video (by fps, timestamps, or scene changes) and return the first " +
        "few inline so the model can see what happened.",
      inputSchema,
      outputSchema: looseOutput({
        frameDir: z.string(),
        frameCount: z.number().int(),
        frames: z.array(z.string()),
        mode: z.string(),
      }),
      // outputDir is the caller's folder, and a frame path already there is
      // replaced (#489).
      annotations: WRITES_FILE,
    },
    async (asked, extra) => {
      requireFfmpeg();
      // A marker names the window instead of seconds (#590).
      const given = await lookWindowArgs(getStore(), asked, { start: "start", end: "end" }, extra.signal);
      // A running session is read from a copy of what it has written (#527).
      // Explicit timestamps can point anywhere, so they need the whole recording.
      const src = await lookSource(getStore(), given, { whole: given.timestamps !== undefined && given.timestamps.length > 0 });
      try {
        // Explicit timestamps say where to look, so they take no default window.
        const byTimes = given.timestamps !== undefined && given.timestamps.length > 0;
        const args = { ...given, input: src.input, start: byTimes ? given.start : src.start, end: src.end };
        requireInput(args.input);
        const hasFps = args.fps !== undefined;
        const hasTs = args.timestamps !== undefined && args.timestamps.length > 0;
        const mode = args.mode ?? (hasTs ? "timestamps" : "fps");
        const valid =
          mode === "scenes" ? !hasFps && !hasTs
          : mode === "fps" ? hasFps && !hasTs
          : hasTs && !hasFps;
        if (!valid) {
          throw new ScreencastError(
            "Use exactly one way to pick frames: fps (fixed rate), timestamps " +
              "(explicit offsets), or mode: 'scenes' (with neither fps nor timestamps).",
          );
        }

        const maxFrames = args.maxFrames ?? DEFAULT_MAX_FRAMES;
        if (hasTs && args.timestamps!.length > maxFrames) {
          throw new ScreencastError(
            `${args.timestamps!.length} timestamps exceeds maxFrames (${maxFrames}). ` +
              `Pass fewer timestamps, or raise maxFrames (up to ${MAX_FRAMES_CEILING}).`,
          );
        }
        // Size an fps request against the video's length before writing
        // anything, so a high rate on a long recording cannot fill the disk (#80).
        // The video's own length, not the container's: audio can run longer,
        // and a frame time after the last frame writes nothing (#609).
        const info = mode === "timestamps" ? null : await probeMedia(args.input);
        const durationSec = info ? (info.videoDurationSec ?? info.durationSec) : null;
        // Explicit timestamps: the length tells a time after the last frame from one past the end (#550).
        const tsInfo = mode === "timestamps" ? await probeMedia(args.input).catch(() => null) : null;
        // A window (#399): fps and scenes look only inside start-end.
        if (mode === "timestamps" && (args.start !== undefined || args.end !== undefined)) {
          throw new ScreencastError("start/end apply to modes fps and scenes; timestamps already say where to look.");
        }
        if ((args.start !== undefined || args.end !== undefined) && durationSec === null) {
          throw new ScreencastError(`Could not read the duration of ${args.input} to check start/end.`);
        }
        const win = durationSec === null ? null : lookWindow(args.start, args.end, durationSec);
        const plan = mode === "fps" ? planFpsSampling(win?.duration ?? durationSec, args.fps!, maxFrames) : null;

        // Scenes (#114): a cheap low-res pass finds where the screen changed;
        // the chosen moments are then grabbed at full size like timestamps.
        let scenes: SceneChange[] | null = null;
        let sceneTimes: number[] = [];
        if (mode === "scenes") {
          const { ffmpeg } = requireFfmpeg();
          const scan = await runCapture(
            ffmpeg,
            buildSceneScanArgs(args.input, args.sceneThreshold ?? DEFAULT_SCENE_THRESHOLD, win ?? undefined),
            jobTimeoutMs(durationSec),
            { signal: extra.signal },
          );
          if (scan.code !== 0) {
            throw runFailure("Scene scan", scan);
          }
          scenes = parseSceneScan(scan.stdout);
          sceneTimes = pickSceneFrames(scenes, maxFrames).map((t) => Math.round((t + (win?.start ?? 0)) * 1000) / 1000);
        }

        const dir = resolveOutputDir(args.outputDir, subdir("frames")) ?? join(subdir("frames"), `sample-${stamp()}-${rand()}`);
        mkdirSync(dir, { recursive: true });

        let frames: string[] = [];
        const skipped: number[] = [];
        if (plan) {
          const isPng = (f: string) => f.endsWith(".png");
          // Snapshot any pre-existing PNGs so a reused outputDir does not
          // contaminate the result; return only the frames this run wrote.
          // A folder that already has frame_NNNNN.png gets a per-run prefix
          // so this run neither overwrites nor loses them (#283).
          const before = new Set(readdirSync(dir).filter(isPng));
          const prefix = pickFramePrefix(before, `${stamp()}-${rand()}`);
          const length = win?.duration ?? durationSec;
          if (!args.dedupe && length !== null && length > 0 && 1 / plan.fps >= SEEK_MIN_STEP_SEC) {
            // Sparse (#468): one input seek per frame, as the OCR scan does
            // (#391); the fps filter would decode every frame of the video.
            // Same names and clock as the filter: frame n at start + (n-1)/fps.
            const start = win?.start ?? 0;
            const times = seekTimes(length, 1 / plan.fps, maxFrames).map((t) => Math.round((start + t) * 1000) / 1000);
            const outs = await mapPool(times, async (t, i) => {
              const out = join(dir, `${prefix}${String(i + 1).padStart(5, "0")}.png`);
              // Kept on the last frame, as explicit timestamps are (#609).
              await runFfmpeg(buildSampleAtTimestampArgs(args.input, info ? frameAt(t, info) : t, out), 60_000, { signal: extra.signal });
              return out;
            });
            for (const [i, out] of outs.entries()) if (!existsSync(out)) skipped.push(times[i]!);
          } else {
            const pattern = sequencePattern(dir, `${prefix}%05d.png`);
            await runFfmpeg(
              buildSampleByFpsArgs(args.input, plan.fps, pattern, maxFrames, args.dedupe === true, win ?? undefined),
              jobTimeoutMs(durationSec),
              { signal: extra.signal },
            );
          }
          frames = readdirSync(dir)
            .filter((f) => isPng(f) && f.startsWith(prefix) && !before.has(f))
            .sort()
            .map((f) => join(dir, f));
        } else {
          const ts = mode === "scenes" ? sceneTimes : args.timestamps!;
          // Several ffmpeg grabs at once, results in timestamp order (#290).
          const outs = await mapPool(ts, async (t, i) => {
            const out = join(dir, `frame_${String(i).padStart(3, "0")}_${t}s.png`);
            // Clear any stale file at this path (reused outputDir) so existence
            // after the run reflects only what this invocation wrote.
            rmSync(out, { force: true });
            // A scene time is grabbed half a frame early so the changed frame
            // itself comes back, not the next one (#608).
            const at = mode === "scenes" && info ? sceneGrabTime(t, info) : tsInfo ? frameAt(t, tsInfo) : t;
            await runFfmpeg(buildSampleAtTimestampArgs(args.input, at, out), 60_000, { signal: extra.signal });
            return out;
          });
          for (const [i, out] of outs.entries()) {
            // A timestamp past the end of the video makes ffmpeg exit 0 without
            // writing a file. Report only frames that actually exist (#35).
            if (existsSync(out)) frames.push(out);
            else skipped.push(ts[i]!);
          }
        }

        const inline =
          args.returnImages === false
            ? { images: [], omitted: 0 }
            : await encodeInlineImages(
                frames,
                args.maxImageWidth ?? DEFAULT_MAX_IMAGE_WIDTH,
                clampInlineCount(args.maxInlineImages),
              );

        // Times on the recording's clock: a running session's copy may start later (#572).
        const rec = (t: number) => Math.round((t + src.offsetSec) * 1000) / 1000;
        return okResponse(
          {
            frameDir: dir,
            frameCount: frames.length,
            frames,
            ...(win ? { window: { start: rec(win.start), end: rec(win.end) } } : {}),
            ...(src.live ? { live: src.live } : {}),
            mode: plan
              ? `fps=${plan.fps}${args.dedupe ? " (deduped)" : ""}`
              : scenes
                ? `scenes (threshold ${args.sceneThreshold ?? DEFAULT_SCENE_THRESHOLD})`
                : `timestamps=[${args.timestamps!.join(", ")}]`,
            ...(scenes
              ? {
                  frameTimes: sceneTimes.map(rec),
                  sceneChangesFound: scenes.length,
                  ...(scenes.length + 1 > maxFrames
                    ? {
                        capNote:
                          `Found ${scenes.length} scene changes; kept the opening frame and the ` +
                          `${maxFrames - 1} strongest (maxFrames ${maxFrames}). Raise sceneThreshold ` +
                          "to keep only bigger changes, or raise maxFrames.",
                      }
                    : {}),
                }
              : {}),
            ...(plan?.clamped
              ? {
                  requestedFps: args.fps,
                  capNote:
                    `fps=${args.fps} would write about ${plan.requestedFrames} frames, over ` +
                    `maxFrames (${maxFrames}); sampled at fps=${plan.fps} instead so the ` +
                    `frames still span the whole video. Raise maxFrames or use timestamps for more detail.`,
                }
              : {}),
            ...(plan && !plan.clamped && frames.length >= maxFrames
              ? { capNote: `Stopped at maxFrames (${maxFrames}); the video's length could not be probed in advance.` }
              : {}),
            inlineImages: inline.images.length,
            ...(inline.omitted > 0
              ? {
                  inlineNote:
                    `Embedded the first ${inline.images.length} of ${frames.length} frames inline; ` +
                    `the other ${inline.omitted} are on disk at the listed paths.`,
                }
              : {}),
            ...(skipped.length > 0
              ? {
                  skippedTimestamps: skipped,
                  note:
                    `No frame was written for ${skipped.length} timestamp(s) past the ` +
                    `end of the video: [${skipped.join(", ")}].`,
                }
              : {}),
          },
          inline.images,
        );
      } finally {
        src.cleanup();
      }
    },
  );
}
