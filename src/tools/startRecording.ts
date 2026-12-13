import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { buildSessionRecord, checkStartChoices, consentPrompt, startResult, CAPTURE_BACKENDS, type CaptureBackend } from "../utils/startPlan.js";
import { MinimizedWindowError, NoWindowMatch, type WindowBounds } from "../utils/windows.js";
import { errorMessage, errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, alwaysOnTopField, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, wgcAvailable } from "../utils/ffmpeg.js";
import {
  buildCaptureArgs,
  captureFrame,
  DEFAULT_FPS,
  DEFAULT_QUALITY,
  DEFAULT_MAX_RECORDING_SEC,
  MAX_RECORDING_CAP_SEC,
  resolveMaxDuration,
  captureKeyframeArgs,
  parseTarget,
  type Quality,
} from "../utils/targets.js";
import { QUALITIES } from "../utils/encode.js";
import { captureReport, holdPin, minimizeRestored, prepareCapture, resolveCaptureTarget, RESTORE_NOTE, type PreparedCapture } from "../utils/resolveTarget.js";
import { chooseBackend, type WindowPin } from "../utils/windowControl.js";
import { resolveLoopbackDevice, resolveVideoDevice } from "../utils/audioDevices.js";
import { confirmCapture, describeTarget } from "../utils/consent.js";
import { assertReplaceAllowed, resolveOutput, subdir, stamp, rand } from "../utils/paths.js";
import { beginStart, getStore, isShuttingDown } from "../context.js";
import { killPid, serverIdentity, type SessionRecord, type SessionStore } from "../utils/sessions.js";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { armStart, describeConditions, DEFAULT_ARM_TIMEOUT_SEC, DEFAULT_AUTO_SAVES, DEFAULT_POST_ROLL_SEC, MAX_ARM_TIMEOUT_SEC, MAX_AUTO_SAVES, MAX_POST_ROLL_SEC } from "../utils/triggers.js";
import { LogTailer, MAX_LOG_SOURCES, logsPath } from "../utils/logTail.js";
import {
  buildDdaInputArgs,
  ddagrabWorks,
  encoderArgs,
  getDxgiOutputs,
  planDdaSource,
  resolveEncoder,
  startWithEncoderFallback,
  type EncoderPick,
  type VideoEncoder,
} from "../utils/gpu.js";
import {
  attachExitHandler,
  captureStartMs,
  settleCapture,
  spawnWgcRecorder,
  tailLines,
  watchStderr,
  type CaptureWatch,
} from "../utils/recorder.js";
import { partsDir, webcamOutputPath, webcamPartPath, type SegmentCapture, type WgcSegment } from "../utils/pause.js";
import { WGC_NO_FRAME } from "../utils/wgc.js";
import { basename, dirname, join } from "node:path";
import { diskCheck, freeBytesFor } from "../utils/storage.js";
import { MAX_REPLAY_SEC, MIN_REPLAY_SEC, discardReplay, planReplayBuffer, prepareReplayDir, replayEventRotateSec, resetReplaySegments, segmentOutputArgs } from "../utils/replay.js";
import { overwriteField } from "../utils/editTool.js";
import { DEFAULT_KEY_MODE, eventPaths, hotkeysTaken, prepareEventPaths, startEventLogger, stopEventLogger, type HotkeyAction, type KeyMode } from "../utils/events.js";
import { parseCaptureStart } from "../utils/clock.js";
import { hotkeyHandler, markRestores, textWatcher, trackEventLog, trackLogs, trackPerf, watchSaveWhen, watchStopWhen, windowExists } from "../utils/sessionWatchers.js";
// Moved to utils/sessionWatchers.ts (#480); tests import them from here.
export { hotkeyHandler, textOnTarget, textWatcher, trackLogs, trackPerf, watchSaveWhen } from "../utils/sessionWatchers.js";

const inputSchema = {
  target: z
    .string()
    .describe(
      "full | monitor:<i> (0 = primary) | window:<title> (or window:exe=<app.exe> / window:hwnd=<n>) | " +
        "region:<x>,<y>,<w>,<h>. With gdigrab a window's rectangle is resolved once at start (visible, " +
        "on top); it does not follow the window.",
    ),
  exactTitle: z
    .boolean()
    .optional()
    .describe(
      "window: targets match the whole title only, never a substring (default false).",
    ),
  fps: z
    .number()
    .int()
    .min(1)
    .max(120)
    .optional()
    .describe(`Frames per second (default ${DEFAULT_FPS}).`),
  quality: z
    .enum(QUALITIES)
    .optional()
    .describe(`Encoder preset (default ${DEFAULT_QUALITY}).`),
  audio: z
    .object({
      source: z
        .enum(["system", "none"])
        .describe("system = what the machine plays (needs a loopback device); none = video only."),
      device: z
        .string()
        .optional()
        .describe("dshow loopback device (from list_audio_devices); auto-detected if omitted."),
    })
    .optional()
    .describe("Audio (default none). No microphone capture."),
  output: z
    .string()
    .optional()
    .describe("Output .mp4 path (default under SCREENCAST_HOME/recordings)."),
  overwrite: overwriteField,
  label: z.string().min(1).max(80).optional().describe("Name for list_sessions query."),
  maxDurationSec: z
    .number()
    .int()
    .min(0)
    .max(MAX_RECORDING_CAP_SEC)
    .optional()
    .describe(
      `Auto-stop after this many seconds (default ${DEFAULT_MAX_RECORDING_SEC} or ` +
        "SCREENCAST_MAX_RECORDING_SEC; max 7 days; 0 = no cap).",
    ),
  events: z
    .boolean()
    .optional()
    .describe(
      "Also log clicks, scroll, cursor, and typing (video-timed, video pixels) for read_events " +
        "(default false; ~1 s slower start).",
    ),
  keys: z
    .enum(["masked", "shortcuts"])
    .optional()
    .describe(
      "With events: masked (default) logs typing only as 0.5 s-grid bursts, never keys; shortcuts " +
        "also names Ctrl/Alt/Win chords. Typed text is never logged.",
    ),
  focus: z
    .enum(["app", "title"])
    .optional()
    .describe("Log app switches (implies events); title adds window titles."),
  logs: z
    .array(z.object({ path: z.string().min(1), label: z.string().min(1).max(40).optional() }))
    .min(1)
    .max(MAX_LOG_SOURCES)
    .optional()
    .describe("Log files to follow onto the video clock."),
  perf: z.boolean().optional().describe("Sample CPU/memory (and a window's app) to <rec>.perf.jsonl."),
  hotkeys: z.boolean().optional().describe("Ctrl+Alt+Shift+M adds a marker, +S stops (implies events)."),
  elements: z.boolean().optional().describe('Name the UI element each click hits, e.g. "Save" button (implies events).'),
  cursor: z
    .enum(["os", "events"])
    .optional()
    .describe('events: leave the OS cursor out and log it (implies events) for the cursor tool to redraw.'),
  backend: z
    .enum(CAPTURE_BACKENDS)
    .optional()
    .describe(
      "Unset: windows use wgc, else gdigrab pinned on top. gdigrab: the screen rectangle. wgc (window:, FFmpeg 8+): " +
        "the window even when covered; client area, no pause. ddagrab: one display on the GPU.",
    ),
  alwaysOnTop: alwaysOnTopField,
  encoder: z
    .enum(["auto", "x264", "nvenc", "qsv", "amf"])
    .optional()
    .describe("auto = first working GPU encoder, else x264 (default with ddagrab; else x264)."),
  webcam: z
    .object({
      device: z.string().optional().describe("list_video_devices name (default: first)."),
      corner: z.enum(["top_left", "top_right", "bottom_left", "bottom_right"]).optional(),
      size: z.number().min(0.1).max(0.5).optional().describe("Share of width (0.25)."),
      shape: z.enum(["rect", "circle"]).optional(),
    })
    .optional()
    .describe("Also record a camera to <output>.webcam.mp4, aligned for overlay."),
  replayBufferSec: z
    .number()
    .int()
    .min(MIN_REPLAY_SEC)
    .max(MAX_REPLAY_SEC)
    .optional()
    .describe("Instant replay: keep only the last N s (bounded disk) for save_replay. gdigrab or ddagrab, not wgc."),
  startWhen: z
    .object({
      window: z.string().min(1).optional().describe('A window: target that must exist, e.g. "window:Error".'),
      text: z.string().min(1).max(200).optional().describe("Text that must be on target (OCR)."),
      timeoutSec: z.number().positive().max(MAX_ARM_TIMEOUT_SEC).optional().describe(`Default ${DEFAULT_ARM_TIMEOUT_SEC}.`),
    })
    .optional()
    .describe("Arm: start once these hold (stop_recording disarms)."),
  stopWhen: z.object({ text: z.string().min(1).max(200) }).optional().describe("Stop once this text shows (OCR)."),
  saveWhen: z
    .object({
      text: z.string().min(1).max(200),
      lastSec: z.number().positive().max(MAX_REPLAY_SEC).optional(),
      postRollSec: z.number().min(0).max(MAX_POST_ROLL_SEC).optional(),
      maxSaves: z.number().int().min(1).max(MAX_AUTO_SAVES).optional(),
    })
    .optional()
    .describe(`Replay buffer: save_replay when text shows (OCR), postRollSec (${DEFAULT_POST_ROLL_SEC}) later; re-arms once it goes (maxSaves ${DEFAULT_AUTO_SAVES}).`),
};

/** The backend the start an arm fires will use, so its text check reads the
 * target the way the recording will (#485, as stopWhen does since #388): the
 * named one, else WGC for a window when the start would choose it. Pure apart
 * from the ffmpeg feature check. */
export function armBackend(args: Pick<StartArgs, "target" | "backend" | "alwaysOnTop" | "replayBufferSec" | "webcam">): CaptureBackend | undefined {
  if (args.backend) return args.backend;
  const isWindow = parseTarget(args.target).kind === "window";
  if (!isWindow) return undefined;
  return chooseBackend({
    alwaysOnTop: args.alwaysOnTop,
    isWindow,
    wgcAvailable: wgcAvailable(),
    wgcCompatible: args.replayBufferSec === undefined && !args.webcam,
    occluded: false,
    mode: "record",
  }).backend;
}

/** Whether a start asks for consent: "granted" when it was asked already,
 * for this target, at arm time (#336) or by the first attempt before a WGC
 * fallback (#436). Passed explicitly (#480): it was a WeakSet keyed on the
 * arguments object, which any copy of the arguments silently dropped. */
type Consent = "ask" | "granted";

/** The arguments with what other options imply made explicit: a cursor
 * redrawn from events, focus, elements and hotkeys all need the event log
 * (#170). A copy; the caller's object is not changed (#480). */
function withImpliedEvents(args: StartArgs): StartArgs {
  const implied = args.cursor === "events" || !!args.focus || !!args.elements || !!args.hotkeys;
  return implied && !args.events ? { ...args, events: true } : args;
}

/** The capture's frame size, for the encoder's limits (#253); undefined when
 * it is not known up front. */
function frameSize(target: Parameters<typeof captureFrame>[0], monitors: Parameters<typeof captureFrame>[1]): { width: number; height: number } | undefined {
  try {
    const f = captureFrame(target, monitors);
    return { width: f.w, height: f.h };
  } catch {
    return undefined;
  }
}

/** The camera's first-frame epoch from its banner (input 1, or 2 after audio). */
function webcamStart(watch: CaptureWatch, audio: boolean): { webcamStartMs?: number } {
  const ms = parseCaptureStart(watch.head(), audio ? 2 : 1);
  return ms !== null ? { webcamStartMs: ms } : {};
}

type StartArgs = z.infer<z.ZodObject<typeof inputSchema>>;
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * What a start has taken so far (#307): the event logger, its raw log, the
 * replay ring, the webcam parts, and the capture process. On any failure
 * before the session is registered, release() gives all of it back in one
 * place; once the session exists, handOff() leaves them to its finalizers.
 */
class StartResources {
  output?: string;
  webcamRaw?: string;
  replay?: ReturnType<typeof planReplayBuffer>;
  evPaths?: { raw: string; jsonl: string } | null;
  logger?: ChildProcess | null;
  child?: ChildProcess;
  pin?: WindowPin | null;
  /** The capture plan, to minimize a window it restored (#387). */
  capture?: PreparedCapture;
  private owned = true;

  handOff(): void {
    this.owned = false;
  }

  async release(): Promise<void> {
    if (!this.owned) return;
    this.owned = false;
    if (this.child?.pid !== undefined && this.child.exitCode == null) killPid(this.child.pid);
    this.pin?.release();
    if (this.capture) await minimizeRestored(this.capture);
    if (this.logger) await stopEventLogger(this.logger);
    if (this.evPaths) rmSync(this.evPaths.raw, { force: true });
    if (this.replay) discardReplay(this.replay);
    if (this.webcamRaw && this.output) rmSync(partsDir(this.output), { recursive: true, force: true });
  }
}

/** Everything one capture attempt needs, for an encoder pick. */
interface CapturePlan {
  id: string;
  ffmpeg: string;
  backend: CaptureBackend;
  target: Parameters<typeof buildCaptureArgs>[0];
  monitors: Parameters<typeof captureFrame>[1];
  window?: WindowBounds;
  fps: number;
  quality: Quality;
  audio?: { device: string };
  hideCursor: boolean;
  dda: ReturnType<typeof planDdaSource> | null;
  webcamDevice?: string;
  webcamRaw?: string;
  output: string;
  maxDurationSec: number;
  replay: ReturnType<typeof planReplayBuffer> | null;
}

/** Spawn the capture with an encoder and wait until it is running or has
 * exited (a bad window, a busy device). */
async function launchCapture(c: CapturePlan, p: EncoderPick) {
  const hw = p.encoder !== "x264";
  const captureOpts = {
    fps: c.fps,
    quality: c.quality,
    monitors: c.monitors,
    audio: c.audio,
    drawMouse: !c.hideCursor,
    ...(c.dda ? { videoInput: buildDdaInputArgs(c.dda, c.fps, { download: !p.gpuFrames, drawMouse: !c.hideCursor }) } : {}),
    ...(hw ? { videoCodec: encoderArgs(p.encoder, c.quality, { gpuFrames: p.gpuFrames }) } : {}),
  };
  const webcam = c.webcamDevice ? { device: c.webcamDevice, ...(hw ? { codec: encoderArgs(p.encoder, c.quality) } : {}) } : undefined;
  const captureArgs = buildCaptureArgs(c.target, {
    ...captureOpts,
    output: c.output,
    maxDurationSec: c.maxDurationSec,
    ...(webcam && c.webcamRaw ? { webcam: { ...webcam, output: c.webcamRaw } } : {}),
  });
  const ffArgs = c.replay ? segmentOutputArgs(captureArgs, c.replay) : captureArgs;
  // Kept on the session too, so resume can start the next part (#316).
  const wgc: WgcSegment | undefined =
    c.backend === "wgc"
      ? { hwnd: c.window!.hwnd!, fps: c.fps, encode: [...encoderArgs(p.encoder, c.quality), ...captureKeyframeArgs(c.fps)], cursor: !c.hideCursor, ...(c.audio ? { audioDevice: c.audio.device } : {}) }
      : undefined;
  // Shutdown may have begun during this call's awaits (consent, checks), and
  // its stop pass may be over: start nothing now.
  if (isShuttingDown()) throw new ScreencastError("The server is shutting down; the recording was not started.");
  const spawnedAt = Date.now();
  const child = wgc
    ? spawnWgcRecorder({ ffmpeg: c.ffmpeg, ...wgc, output: c.output, maxDurationSec: c.maxDurationSec })
    : spawn(c.ffmpeg, ffArgs, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  // The head keeps the input banner, whose start: time aligns events.
  // Warnings and dropped frames go to the client as log messages (#222).
  const watch = watchStderr(child, c.id);
  const settled = await settleCapture(child, watch, c.backend);
  return { captureOpts, webcam, wgc, child, watch, spawnedAt, settled };
}

/** Triggered recording (#336): arm now, and start later with the same args
 * through the tool's own handler. Consent is asked here, describing the
 * trigger, and not again when it fires. */
async function armRecording(server: McpServer, args: StartArgs, extra: Extra): Promise<CallToolResult> {
  try {
    const when = args.startWhen!;
    if (!when.window && !when.text) throw new ScreencastError("startWhen needs window and/or text.");
    const timeoutSec = when.timeoutSec ?? DEFAULT_ARM_TIMEOUT_SEC;
    const conditions = { ...(when.window ? { window: when.window } : {}), ...(when.text ? { text: when.text } : {}) };
    // A minimized window is fine here: the start restores it, as it does
    // without startWhen (#404). A window that is not open yet is fine too:
    // the start resolves it again when it fires, and the window waited for
    // may be the target itself (#485). Any other problem fails now.
    const minimized = await resolveCaptureTarget(args.target, { exactTitle: args.exactTitle, backend: args.backend }).then(
      () => false,
      (err: unknown) => {
        if (err instanceof MinimizedWindowError) return true;
        if (err instanceof NoWindowMatch) return false;
        throw err;
      },
    );
    // Text is read from the target, and a minimized window shows none, so the
    // arm would only time out (#485).
    if (minimized && when.text) {
      throw new ScreencastError(
        `startWhen.text reads the target window, which is minimized, so the text could never show.`,
        "Restore the window before arming, or wait for it with startWhen.window instead.",
      );
    }
    const backend = armBackend(args);
    // The start this arm fires is not asked again, so this question names
    // everything it will capture, as a direct start's does (#222): what the
    // other options imply, and the devices, resolved now and kept for the
    // start so the ones approved are the ones used.
    const full = withImpliedEvents(args);
    const audioDevice = full.audio?.source === "system" ? await resolveLoopbackDevice(full.audio.device) : undefined;
    const webcamDevice = full.webcam ? await resolveVideoDevice(full.webcam.device) : undefined;
    const what = consentPrompt({
      target: describeTarget(full.target),
      replayBufferSec: full.replayBufferSec,
      maxDurationSec: resolveMaxDuration(full.maxDurationSec),
      audioDevice,
      webcamDevice,
      events: !!full.events,
      focus: full.focus,
      elements: full.elements,
      hotkeys: full.hotkeys,
      output: full.output ?? `a new file in ${subdir("recordings")}`,
    });
    await confirmCapture(server, `When ${describeConditions(conditions)} (within ${timeoutSec} s): ${what}`, extra.signal);
    const startArgs: StartArgs = {
      ...full,
      startWhen: undefined,
      ...(full.audio && audioDevice ? { audio: { ...full.audio, device: audioDevice } } : {}),
      ...(full.webcam && webcamDevice ? { webcam: { ...full.webcam, device: webcamDevice } } : {}),
    };
    const arm = armStart({
      conditions,
      target: args.target,
      timeoutSec,
      checks: [
        ...(when.window ? [() => windowExists(when.window!)] : []),
        ...(when.text ? [textWatcher(args.target, args.exactTitle, when.text, backend)] : []),
      ],
      // Consent was asked above; the start it fires is not asked again. The
      // arm outlives this request, so the start gets a signal of its own.
      fire: async () => (await startSession(server, startArgs, { ...extra, signal: new AbortController().signal }, "granted")).sessionId,
    });
    return okResponse({
      sessionId: arm.id,
      status: "armed",
      backend: args.backend ?? "auto",
      outputPath: "",
      waitingFor: describeConditions(conditions),
      timeoutSec,
      note: "Nothing is recorded yet. get_session with this id shows when it starts (and its recording's sessionId); stop_recording with it disarms.",
    });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Everything decided before the first resource is taken: the target, the
 * option checks, devices, consent, and the encoder. Throws on a problem. */
async function prepareStart(server: McpServer, args: StartArgs, extra: Extra, consent: Consent) {
  const { ffmpeg } = requireFfmpeg();
  // A cursor left out of the video is redrawn from the event log (#170).
  const hideCursor = args.cursor === "events";
  // Instant replay (#197): a segment ring instead of one mp4.
  const replay = args.replayBufferSec !== undefined ? planReplayBuffer(args.replayBufferSec) : null;
  const fps = args.fps ?? DEFAULT_FPS;
  const quality: Quality = (args.quality as Quality) ?? DEFAULT_QUALITY;
  const maxDurationSec = resolveMaxDuration(args.maxDurationSec);
  const output = resolveOutput(args.output, subdir("recordings"), `rec-${stamp()}-${rand()}.mp4`, args.overwrite);
  // What the recording writes beside its output, the webcam file and the
  // parts folder (removed when it ends), obeys the output's guard (#256).
  if (args.webcam) assertReplaceAllowed(webcamOutputPath(output), args.overwrite);
  assertReplaceAllowed(partsDir(output), args.overwrite);
  // A nearly full drive fails partway with a write error (#354).
  const disk = diskCheck(await freeBytesFor(dirname(output)));
  if (disk.refuse) throw new ScreencastError(disk.refuse, "Free some space (delete_recording removes old recordings), or record to another drive with output.");
  // Devices are resolved up front so a missing one fails before anything
  // is spawned, with a clear install hint.
  const audio = args.audio?.source === "system" ? { device: await resolveLoopbackDevice(args.audio.device) } : undefined;
  const webcamDevice = args.webcam ? await resolveVideoDevice(args.webcam.device) : undefined;
  const needsConsent = consent === "ask";
  const prompt = (window?: { matchedTitle: string }) =>
    consentPrompt({
      target: describeTarget(args.target, window),
      replayBufferSec: replay?.bufferSec,
      maxDurationSec,
      audioDevice: audio?.device,
      webcamDevice,
      events: !!args.events,
      focus: args.focus,
      elements: args.elements,
      hotkeys: args.hotkeys,
      output,
    });
  // A window target picks its backend and is restored if minimized, after
  // consent (#387).
  let asked = false;
  const capture = await prepareCapture(args.target, {
    exactTitle: args.exactTitle,
    backend: args.backend,
    alwaysOnTop: args.alwaysOnTop,
    mode: "record",
    wgcCompatible: args.replayBufferSec === undefined && !args.webcam,
    signal: extra.signal,
    beforeRestore: async (w) => {
      if (!needsConsent) return;
      await confirmCapture(server, prompt(w) + RESTORE_NOTE, extra.signal);
      asked = true;
    },
  });
  try {
    const { target, monitors, window } = capture.resolved;
    const backend: CaptureBackend = capture.backend;
    checkStartChoices(
      { backend, systemAudio: args.audio?.source === "system", replay: args.replayBufferSec !== undefined, webcam: !!args.webcam, logs: !!args.logs, perf: !!args.perf, saveWhen: !!args.saveWhen },
      { windowHwnd: !!window?.hwnd, wgcAvailable: backend === "wgc" && wgcAvailable() },
    );
    // ddagrab captures one display, picked by its DXGI output (#199).
    const dda = backend === "ddagrab" ? planDdaSource(captureFrame(target, monitors), await getDxgiOutputs()) : null;
    if (needsConsent && !asked) await confirmCapture(server, prompt(window), extra.signal);

    // GPU encode (#199): auto probes once per process, else libx264. The
    // capture's size rules out a hardware encoder it is too big for (#253);
    // a wgc window's size is only known once its recorder runs.
    const firstPick = await resolveEncoder(
      args.encoder ?? (backend === "ddagrab" ? "auto" : "x264"),
      backend === "ddagrab" ? "ddagrab" : "gdigrab",
      ffmpeg,
      undefined,
      backend === "wgc" ? undefined : frameSize(target, monitors),
    );
    const ddaUsable = async (p: EncoderPick) => !dda || p.gpuFrames || (await ddagrabWorks(ffmpeg));
    if (!(await ddaUsable(firstPick))) {
      throw new ScreencastError("Desktop Duplication (ddagrab) does not capture on this machine (a remote session, or no D3D11 GPU).", 'Use backend "gdigrab".');
    }

    return { ffmpeg, hideCursor, target, monitors, window, backend, replay, fps, quality, maxDurationSec, output, audio, webcamDevice, dda, firstPick, ddaUsable, diskNote: disk.note, capture };
  } catch (err) {
    // A window restored for this start goes back to minimized (#387).
    await minimizeRestored(capture);
    throw err;
  }
}
/** The video clock's zero, the event log's frame, and the session record,
 * once the capture runs. */
function sessionRecordFor(
  args: StartArgs,
  prep: Awaited<ReturnType<typeof prepareStart>>,
  run: {
    id: string;
    child: ChildProcess;
    watch: CaptureWatch;
    spawnedAt: number;
    captureOpts: SegmentCapture["opts"];
    webcam: SegmentCapture["webcam"];
    wgc?: WgcSegment;
    encoder: VideoEncoder;
    evPaths: { raw: string; jsonl: string } | null;
    keyMode: KeyMode;
    webcamRaw?: string;
  },
) {
  const { target, monitors, window, backend, output, fps, quality, maxDurationSec, replay, audio, webcamDevice } = prep;
  // The video clock's zero, for add_marker (#174) and the event log.
  const startMs = captureStartMs(run.watch, backend, run.spawnedAt);
  let frame = args.events ? captureFrame(target, monitors) : null;
  // wgc frames the client area; its size is known once the recorder starts.
  if (backend === "wgc" && frame && window?.client) {
    const m = /wgc: (\d+)x(\d+)/.exec(run.watch.head());
    frame = { x: window.client.x, y: window.client.y, w: m ? Number(m[1]) : frame.w, h: m ? Number(m[2]) : frame.h };
  }
  const record = buildSessionRecord({
    id: run.id,
    target: args.target,
    label: args.label,
    output,
    fps,
    quality,
    pid: run.child.pid ?? null,
    spawnedAt: run.spawnedAt,
    startMs,
    maxDurationSec,
    window,
    backend,
    encoder: run.encoder,
    ...(run.evPaths ? { events: { jsonl: run.evPaths.jsonl, raw: run.evPaths.raw, keys: run.keyMode, frame } } : {}),
    ...(replay ? { replay } : {}),
    capture: { target, opts: run.captureOpts, ...(run.webcam ? { webcam: run.webcam } : {}), ...(run.wgc ? { wgc: run.wgc } : {}) },
    ...(webcamDevice && run.webcamRaw
      ? { webcam: { device: webcamDevice, rawPath: run.webcamRaw, startMs: webcamStart(run.watch, !!audio).webcamStartMs, corner: args.webcam?.corner, size: args.webcam?.size, shape: args.webcam?.shape } }
      : {}),
    processImage: backend === "wgc" ? basename(process.execPath).toLowerCase() : "ffmpeg.exe",
    identity: serverIdentity(),
  });
  return { startMs, frame, record };
}

/** Register the child for shutdown first; if the registry write fails, the
 * caller's release() stops the capture rather than leave one nothing can
 * reach (#207). */
function registerSession(store: SessionStore, record: SessionRecord, child: ChildProcess): void {
  store.attachChild(record.id, child);
  try {
    store.create(record);
  } catch (err) {
    store.detachChild(record.id);
    throw new ScreencastError(`Recording stopped: the session registry could not be written (${errorMessage(err)}).`);
  }
}

/** Said in the result when an unset backend fell back from WGC (#436). */
export const WGC_FALLBACK_NOTE =
  "Window capture (wgc) got no frame from the window (an idle window may not repaint), so this records with gdigrab, " +
  "the window pinned on top until the recording stops.";

/** True when a start failed because WGC never got a first frame and the
 * caller left backend unset, so gdigrab can take over (#436). Pure. */
export function wgcFallbackWanted(requested: string | undefined, error: unknown): boolean {
  if (requested !== undefined) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return /window capture/.test(msg) && NO_FRAME.test(msg);
}

/** The WGC recorder's lines for a window that never gave a frame. */
const NO_FRAME = WGC_NO_FRAME;

/** Throws when the start_recording request was cancelled (#445). */
function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new ScreencastError("Recording not started: the request was cancelled.");
}

/** One attempt at starting: prepare, take resources into `res`, spawn, and
 * register the session. Throws on failure; the caller releases `res`. */
async function startOnce(
  server: McpServer,
  given: StartArgs,
  extra: Extra,
  res: StartResources,
  opts: { consent: Consent; fallbackNote?: string },
): Promise<{ result: CallToolResult; sessionId: string }> {
  const args = withImpliedEvents(given);
  const fallbackNote = opts.fallbackNote;
  const prep = await prepareStart(server, args, extra, opts.consent);
  const { ffmpeg, hideCursor, target, monitors, window, backend, replay, fps, quality, maxDurationSec, output, audio, webcamDevice, dda, firstPick, ddaUsable } = prep;
  // From here on every resource taken is released by one path on failure.
  res.output = output;
  res.capture = prep.capture;
  // A screen capture of a window keeps it on top until the session ends.
  res.pin = await holdPin(prep.capture);
  if (webcamDevice) {
    res.webcamRaw = webcamPartPath(output, 0);
    mkdirSync(partsDir(output), { recursive: true });
  }
  if (replay) {
    prepareReplayDir(replay);
    res.replay = replay;
  }
  // The event logger starts first so the first frames have events (#118).
  // A replay session's raw log lives in its buffer; save_replay slices the
  // window it needs, and the helper rotates it to about the buffer's
  // length however long the session runs (#258).
  const keyMode: KeyMode = args.keys ?? DEFAULT_KEY_MODE;
  const evPaths = args.events ? (replay ? { raw: join(replay.dir, "events.raw"), jsonl: "" } : eventPaths(output)) : null;
  if (evPaths && !replay) prepareEventPaths(evPaths, args.overwrite);
  res.evPaths = evPaths;
  // App logs (#334): note where each file ends now; following starts once
  // the session exists, and reads from these marks.
  const tailer = args.logs ? new LogTailer(args.logs) : null;
  await tailer?.mark();
  // Hotkeys (#337) act once the session exists; a press before that is ignored.
  let onHotkey: (action: HotkeyAction) => void = () => {};
  res.logger = evPaths
    ? await startEventLogger(evPaths.raw, keyMode, {
        ...(replay ? { rotateSec: replayEventRotateSec(replay.bufferSec) } : {}),
        ...(args.focus ? { focus: args.focus } : {}),
        ...(args.elements ? { elements: true } : {}),
        ...(args.hotkeys ? { hotkeys: true, onHotkey: (a: HotkeyAction) => onHotkey(a) } : {}),
      })
    : null;
  throwIfCancelled(extra.signal);

  const id = `rec-${stamp()}-${rand(6)}`;
  const capture = { id, ffmpeg, backend, target, monitors, window, fps, quality, audio, hideCursor, dda, webcamDevice, webcamRaw: res.webcamRaw, output, maxDurationSec, replay };
  // A hardware encoder that exits during startup is retried once with
  // libx264, and the result says so (#253).
  const started = await startWithEncoderFallback(firstPick, (p) => launchCapture(capture, p), {
    why: (r) => tailLines(r.watch, 3),
    canFallback: () => ddaUsable({ encoder: "x264", gpuFrames: false }),
    beforeRetry: () => {
      if (replay) resetReplaySegments(replay);
    },
  });
  const { run, failure: retried, pick } = started;
  const { child, watch, spawnedAt, captureOpts, webcam, wgc } = run;
  if (run.settled === "exited") {
    const tail = tailLines(watch);
    throw new ScreencastError(
      `Recording failed to start (${backend === "wgc" ? "window capture" : "ffmpeg"} exited immediately):\n${tail}` +
        (retried ? `\n(Retried with libx264 after ${retried})` : ""),
      ...(backend === "wgc" && NO_FRAME.test(tail) ? ['The window may be idle and not repainting; try backend: "gdigrab" with alwaysOnTop: true.'] : []),
    );
  }
  res.child = child;
  // The client cancelled while the capture was starting: it will never see
  // the session id, so stop the capture rather than record unasked (#445).
  throwIfCancelled(extra.signal);
  const { startMs, frame, record } = sessionRecordFor(args, prep, { id, child, watch, spawnedAt, captureOpts, webcam, wgc, encoder: pick.encoder, evPaths, keyMode, webcamRaw: res.webcamRaw });
  const store = getStore();
  registerSession(store, record, child);
  // The session owns its resources now; finalizers release them.
  res.handOff();
  const logger = res.logger;
  const pin = res.pin;
  if (pin) store.trackFinalizer(id, store.sessionEnded(id).then(() => pin.release()));
  // A window restored for the recording is minimized again when it ends (#387).
  if (prep.capture.restored) store.trackFinalizer(id, store.sessionEnded(id).then(() => minimizeRestored(prep.capture)));
  if (backend === "wgc") markRestores(store, id, child);
  if (logger && evPaths) trackEventLog(store, id, { logger, evPaths, keyMode, startMs, frame, replay, child });
  // Keep the on-disk record consistent if the child dies on its own: a
  // crash is "failed" with the stderr tail, a clean exit the cap or the
  // window closing (#240).
  attachExitHandler(store, id, child, { backend, maxDurationSec, spawnedAt, watch });
  // On a replay buffer they keep only the buffer's window, for save_replay (#563).
  const replaySec = replay ? args.replayBufferSec : undefined;
  if (args.perf) trackPerf(store, id, { output, startMs, window, ...(replaySec !== undefined && { replaySec }) });
  if (tailer && args.logs) trackLogs(store, id, { tailer, logs: args.logs, output, startMs, replay: replaySec !== undefined });
  if (args.hotkeys) onHotkey = hotkeyHandler(store, id);
  if (args.stopWhen) watchStopWhen(store, id, { target: args.target, exactTitle: args.exactTitle, text: args.stopWhen.text, backend });
  if (args.saveWhen) watchSaveWhen(store, id, { target: args.target, exactTitle: args.exactTitle, when: args.saveWhen });

  const result = okResponse({
    ...startResult({
      record,
      audioDevice: audio?.device,
      maxDurationSec,
      encoder: pick.encoder,
      encoderNote: pick.note,
      diskNote: prep.diskNote,
      ...(dda ? { gpuFrames: pick.gpuFrames } : {}),
      webcamDevice,
      window,
      ...(evPaths ? { events: { jsonl: evPaths.jsonl, keys: keyMode } } : {}),
      ...(args.logs ? { logs: { path: logsPath(output), missing: args.logs.some((l) => !existsSync(l.path)) } } : {}),
      ...(args.hotkeys ? { hotkeys: { taken: logger ? hotkeysTaken(logger) : [] } } : {}),
      ...(replay ? { replay: { ...replay, events: !!evPaths } } : {}),
    }),
    ...captureReport(prep.capture),
    ...(fallbackNote ? { backendNote: fallbackNote } : {}),
  });
  return { result, sessionId: id };
}

/**
 * Start a recording now: the tool's path, and what an armed start fires
 * (#480: one function, so the arm no longer re-enters the tool and parses its
 * result). Returns the session id; throws on failure, with every resource
 * taken released.
 */
async function startSession(
  server: McpServer,
  args: StartArgs,
  extra: Extra,
  consent: Consent,
): Promise<{ result: CallToolResult; sessionId: string }> {
  // Shutdown waits for this call so it can stop what it spawns (#285).
  let release = (): void => {};
  let res = new StartResources();
  try {
    release = beginStart();
    try {
      return await startOnce(server, args, extra, res, { consent });
    } catch (error) {
      // An idle window can give WGC no first frame (#436). When the caller
      // did not ask for WGC, record it the other way instead of failing.
      if (!wgcFallbackWanted(args.backend, error)) throw error;
      throwIfCancelled(extra.signal);
      await res.release();
      res = new StartResources();
      // The first attempt got past consent for this target; do not ask again.
      return await startOnce(server, { ...args, backend: "gdigrab", alwaysOnTop: true }, extra, res, { consent: "granted", fallbackNote: WGC_FALLBACK_NOTE });
    }
  } catch (error) {
    await res.release();
    throw error;
  } finally {
    release();
  }
}

export function register(server: McpServer): void {
  server.registerTool(
    "start_recording",
    {
      title: "Start Recording",
      description:
        "Start a background screen recording. Returns a session id; finalize it with stop_recording. " +
        "Never auto-starts.",
      inputSchema,
      outputSchema: looseOutput({
        sessionId: z.string(),
        status: z.string(),
        backend: z.string(),
        outputPath: z.string(),
      }),
      annotations: WRITES_FILE,
    },
    async (args, extra): Promise<CallToolResult> => {
      if (args.startWhen) return armRecording(server, args, extra);
      try {
        return (await startSession(server, args, extra, "ask")).result;
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
