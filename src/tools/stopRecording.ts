import { z } from "zod";
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorMessage, errorResponse, okResponse, ScreencastError, type ImageContent } from "../utils/errors.js";
import { STOPS_SESSION, looseOutput } from "../utils/toolSpec.js";
import { probeDuration, probeMedia, requireFfmpeg, runFfmpeg } from "../utils/ffmpeg.js";
import { jobTimeoutMs } from "../utils/jobs.js";
import { buildPosterArgs, evenTimes, renderContactSheet } from "../utils/sheet.js";
import { resolveOutput, subdir, stamp, rand } from "../utils/paths.js";
import { encodeInlineImages, DEFAULT_MAX_IMAGE_WIDTH } from "../utils/images.js";
import { stopSession } from "../utils/lifecycle.js";
import { getStore } from "../context.js";
import { foreignStopRefusal, ownerAliveAsync } from "../utils/sessions.js";
import { disarm, getArm, isArmId, whenStarted } from "../utils/triggers.js";
import { finishReplay, replayEventsPatch, type ReplayStopResult } from "../utils/replay.js";
import { segmentsPending, webcamPlacement, type WebcamInfo } from "../utils/pause.js";
import { captureHealthWarning } from "../utils/recorder.js";

/** A replay buffer's fate, for the stop result (#197). */
function replayReport(r: ReplayStopResult): Record<string, unknown> {
  return {
    saved: r.saved,
    discarded: r.discarded,
    ...(r.save ? { durationSec: r.save.durationSec, eventsPath: r.save.eventsPath } : {}),
    ...(r.error ? { error: r.error, note: "The buffer was kept; call stop_recording with save: true again, or save_replay." } : {}),
  };
}

/** The aligned webcam file and where overlay would put it (#200). */
async function webcamReport(cam: WebcamInfo, output: string): Promise<Record<string, unknown>> {
  if (cam.error || !existsSync(cam.path)) return { error: cam.error ?? `No webcam file was written (${cam.path}).` };
  const size = async (p: string) => {
    try {
      const info = await probeMedia(p);
      return info.width && info.height ? { width: info.width, height: info.height } : null;
    } catch {
      return null;
    }
  };
  const [screen, camSize] = await Promise.all([size(output), size(cam.path)]);
  // A circle is the centre square of the camera, sized by its height.
  const circle = cam.shape === "circle";
  const place = screen && camSize ? webcamPlacement(screen, circle ? { width: 1, height: 1 } : camSize, cam.corner, cam.size) : null;
  return {
    path: cam.path,
    ...(place
      ? {
          overlay: {
            input: output,
            overlay: cam.path,
            x: place.x,
            y: place.y,
            ...(circle ? { height: place.height, shape: "circle" } : { width: place.width }),
          },
          note: "Aligned with the recording: pass `overlay` to the overlay tool (any corner or size works).",
        }
      : {}),
  };
}

/** Frames and tile width of a stop preview sheet: small, so stop stays quick. */
export const PREVIEW_SHEET_COUNT = 6;
export const PREVIEW_TILE_WIDTH = 240;

/** A look at the finished recording for the stop result (#414): one poster
 * frame or a small contact sheet, written under frames/ and returned inline.
 * A preview that cannot be made is reported, never fails the stop. */
async function previewReport(
  kind: "poster" | "sheet",
  video: string,
  durationSec: number | null,
  signal?: AbortSignal,
): Promise<{ preview: Record<string, unknown>; images: ImageContent[] }> {
  try {
    if (!existsSync(video)) return { preview: { kind, error: `No recording at ${video}.` }, images: [] };
    const dur = durationSec ?? (await probeMedia(video)).durationSec;
    if (!(dur !== null && dur > 0)) return { preview: { kind, error: "Could not read the recording's duration." }, images: [] };
    const out = resolveOutput(undefined, subdir("frames"), `${kind}-${stamp()}-${rand()}.png`);
    if (kind === "poster") {
      await runFfmpeg(buildPosterArgs(video, dur, out, 1280), jobTimeoutMs(dur), { signal });
    } else {
      await renderContactSheet(video, evenTimes(dur, PREVIEW_SHEET_COUNT), out, { tileWidth: PREVIEW_TILE_WIDTH }, signal);
    }
    const { images } = await encodeInlineImages([out], DEFAULT_MAX_IMAGE_WIDTH, 1);
    return { preview: { kind, path: out }, images };
  } catch (error) {
    return { preview: { kind, error: errorMessage(error) }, images: [] };
  }
}

const inputSchema = {
  sessionId: z.string().min(1).describe("Session id returned by start_recording."),
  save: z
    .boolean()
    .optional()
    .describe("Replay buffer: write it all to outputPath first (default: discard)."),
  preview: z
    .enum(["none", "poster", "sheet"])
    .optional()
    .describe(`Return a poster or ${PREVIEW_SHEET_COUNT}-frame sheet image too (default none).`),
};

export function register(server: McpServer): void {
  server.registerTool(
    "stop_recording",
    {
      title: "Stop Recording",
      description:
        "Stop a recording gracefully so the file is finalized; returns the path and duration.",
      inputSchema,
      outputSchema: looseOutput({
        sessionId: z.string(),
        status: z.string(),
        outputPath: z.string(),
        durationSec: z.number().nullable(),
        // Declared because `screencast-mcp record` reads it (#501).
        endReason: z.string().nullable().optional(),
      }),
      annotations: STOPS_SESSION,
    },
    async (args, extra) => {
      try {
        const store = getStore();
        const wantPreview = args.preview && args.preview !== "none" ? args.preview : null;
        // An armed recording (#336) that has not started is disarmed; one
        // that started is stopped like any session.
        let sessionId = args.sessionId;
        if (isArmId(sessionId)) {
          let arm = getArm(sessionId);
          if (!arm) throw new ScreencastError(`No armed recording with id "${sessionId}".`);
          // Its conditions just held and the start is under way: let it
          // finish, then stop the session it made (#342).
          if (arm.status === "starting") arm = (await whenStarted(sessionId)) ?? arm;
          const none = { sessionId, outputPath: "", durationSec: null };
          if (disarm(sessionId)) return okResponse({ ...none, status: "cancelled", note: "Disarmed; nothing was recorded." });
          if (!arm.sessionId) return okResponse({ ...none, status: arm.status, ...(arm.error ? { error: arm.error } : {}) });
          sessionId = arm.sessionId;
        }
        const record = store.get(sessionId);
        if (!record) {
          throw new ScreencastError(`No session with id "${args.sessionId}".`);
        }
        if (record.status !== "recording" && record.status !== "paused") {
          // A replay buffer outlives a session that ended on its own (the
          // maxDurationSec cap) until it is saved or discarded here (#197).
          const replay =
            record.replay && existsSync(record.replay.dir)
              ? await finishReplay(record.replay, {
                  save: args.save ?? false,
                  output: record.outputPath,
                  quality: record.quality,
                  tools: requireFfmpeg,
                })
              : undefined;
          const replayEvents = record.replay ? replayEventsPatch(record.replay, replay) : {};
          if (replayEvents.events) store.tryUpdate(record.id, replayEvents);
          // The exit handler probes the length in the background (#344); if
          // this call beat it, probe now. A segmented one is still joining.
          let durationSec = record.durationSec ?? null;
          if (durationSec === null && !segmentsPending(record.segments) && existsSync(record.outputPath)) {
            durationSec = await probeDuration(record.outputPath, { ffprobe: requireFfmpeg().ffprobe }).catch(() => null);
            if (durationSec !== null) store.tryUpdate(record.id, { durationSec });
          }
          const look = !wantPreview
            ? null
            : segmentsPending(record.segments)
              ? { preview: { kind: wantPreview, error: "The recording's segments are still being joined; try contact_sheet shortly." }, images: [] }
              : await previewReport(wantPreview, record.outputPath, durationSec, extra.signal);
          return okResponse(
            {
              ...(replay ? { replay: replayReport(replay) } : {}),
              sessionId: record.id,
              status: record.status,
              outputPath: record.outputPath,
              durationSec,
              endReason: record.endReason ?? null,
              ...(look ? { preview: look.preview } : {}),
              note:
                record.endReason === "max_duration"
                  ? `Recording already ended at its maxDurationSec cap (${record.maxDurationSec}s).`
                  : record.endReason === "window_closed"
                    ? "Recording already ended: the recorded window was closed."
                    : "Session was not active; returning its recorded final state.",
            },
            look?.images,
          );
        }

        // Only the owning instance finalizes a live gdigrab/ddagrab capture (#286).
        const refusal = foreignStopRefusal(record, process.pid, await ownerAliveAsync(record));
        if (refusal) throw new ScreencastError(refusal);

        const { ffprobe } = requireFfmpeg();
        const { record: updated, graceful, durationSec, replay, segments } = await stopSession(store, record, {
          reason: "stopped",
          probe: (path) => probeDuration(path, { ffprobe }),
          saveReplay: args.save,
        });

        const look = wantPreview ? await previewReport(wantPreview, record.outputPath, durationSec ?? null, extra.signal) : null;
        return okResponse(
          {
            sessionId: record.id,
            status: "stopped",
            outputPath: record.outputPath,
            durationSec: durationSec ?? null,
            finalizedGracefully: graceful,
            ...(replay ? { replay: replayReport(replay) } : {}),
            ...(segments && segments.count > 1 ? { segmentsJoined: segments.count } : {}),
            ...(segments?.error ? { segmentsError: segments.error } : {}),
            ...(updated?.webcam ? { webcam: await webcamReport(updated.webcam, record.outputPath) } : {}),
            ...(updated?.events
              ? { eventsPath: updated.events.path, events: updated.events.summary ?? {}, ...(updated.events.error ? { eventsError: updated.events.error } : {}) }
              : {}),
            fileExists: existsSync(record.outputPath),
            // Frame counts and a warning when the capture could not keep up (#464).
            ...(updated?.captureStats ? { captureStats: updated.captureStats } : {}),
            ...(captureHealthWarning(updated?.captureStats, record.fps) ? { warnings: [captureHealthWarning(updated?.captureStats, record.fps)!] } : {}),
            ...(look ? { preview: look.preview } : {}),
            note: graceful
              ? "ffmpeg quit cleanly; file finalized."
              : "Process terminated by pid; fragmented mp4 keeps the file playable.",
            record: updated,
          },
          look?.images,
        );
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
