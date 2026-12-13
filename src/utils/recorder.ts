/**
 * The capture child's life: watching its stderr, deciding it started, and
 * classifying an exit nobody asked for. Shared by start_recording and
 * resume_recording (#200), which starts each later segment the same way.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { errorMessage, ScreencastError } from "./errors.js";
import { assertLocalPath } from "./paths.js";
import { logMessage, StderrWatch , type CaptureStats } from "./logging.js";
import { parseCaptureStart } from "./clock.js";
import { buildCaptureArgs } from "./targets.js";
import { probeDuration, requireFfmpeg } from "./ffmpeg.js";
import { joinSegments, withSessionOp } from "./lifecycle.js";
import {
  partPath,
  partsDir,
  recordedSec,
  remainingCapSec,
  resumeBlocker,
  webcamPartPath,
} from "./pause.js";
import { classifyUnrequestedExit, killPid, type CaptureBackend, type SessionRecord, type SessionStore } from "./sessions.js";
import { wgcRecorderScript } from "./packageRoot.js";
import type { WgcRecorderConfig } from "./wgc.js";

/** Start the wgc recorder process (#113) for one output: a recording, or
 * one part of a paused one (#316). */
export function spawnWgcRecorder(cfg: WgcRecorderConfig): ChildProcess {
  return spawn(process.execPath, [wgcRecorderScript(), JSON.stringify(cfg)], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
}

export interface CaptureWatch {
  /** The first 8 KB of stderr (the input banners). */
  head(): string;
  /** The last 2 KB (the error, if it fails). */
  tail(): string;
  /** When ffmpeg announced its output (≈ the first frame for sources whose
   * banner carries no wall-clock start, like ddagrab). */
  outputAt(): number | null;
  /** The capture's latest frame counts (#464). */
  stats(): CaptureStats | null;
}

/** Frame drops above this share of the frames get a warning (#464). */
const DROP_WARN_SHARE = 0.02;

/** A warning for a capture that dropped too many frames, or null. Pure. */
export function captureHealthWarning(stats: { frames: number; dropped: number } | undefined, fps: number): string | null {
  if (!stats || stats.dropped <= 0) return null;
  const share = stats.dropped / (stats.frames + stats.dropped);
  if (share <= DROP_WARN_SHARE) return null;
  return (
    `The capture dropped ${stats.dropped} of ${stats.frames + stats.dropped} frames (${(share * 100).toFixed(1)}%), so the video stutters. ` +
    `Re-record with a lower fps (now ${fps}), quality "draft", or backend "ddagrab" (GPU capture), or record a smaller target.`
  );
}

/** Collect a capture child's stderr and forward warnings and dropped frames
 * to the client as log messages (#222). */
export function watchStderr(child: ChildProcess, sessionId: string): CaptureWatch {
  let head = "";
  let tail = "";
  let outputAt: number | null = null;
  const watch = new StderrWatch(() => ({ sessionId }));
  child.stderr?.on("data", (d: Buffer) => {
    const text = d.toString();
    tail = (tail + text).slice(-2000);
    if (head.length < 8000) head += text;
    if (outputAt === null && /Output #0/.test(head)) outputAt = Date.now();
    watch.feed(text);
  });
  child.on("error", (err) => {
    tail += `\n${err.message}`;
  });
  return { head: () => head, tail: () => tail, outputAt: () => outputAt, stats: () => watch.stats() };
}

/** The last lines of stderr, for an error message. */
export function tailLines(watch: CaptureWatch, n = 6): string {
  return watch.tail().trim().split("\n").slice(-n).join("\n");
}

/** Wait until the capture is running or has exited. An ffmpeg capture is
 * running once it survives a moment; the wgc recorder says so when its first
 * frame is written (a repaint can take a second). */
export function settleCapture(child: ChildProcess, watch: CaptureWatch, backend: CaptureBackend): Promise<"running" | "exited"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("running"), backend === "wgc" ? 15_000 : backend === "ddagrab" ? 2000 : 1200);
    if (backend === "wgc") {
      child.stderr?.on("data", () => {
        if (parseCaptureStart(watch.head()) !== null) {
          clearTimeout(timer);
          resolve("running");
        }
      });
    }
    child.on("error", () => {
      clearTimeout(timer);
      resolve("exited");
    });
    child.on("exit", () => {
      clearTimeout(timer);
      resolve("exited");
    });
  });
}

/** Epoch ms of the first frame: gdigrab's banner start; ddagrab's lavfi banner
 * starts at 0, so the moment ffmpeg opened its output stands in. */
export function captureStartMs(watch: CaptureWatch, backend: CaptureBackend, spawnedAt: number): number {
  const banner = parseCaptureStart(watch.head());
  if (banner !== null) return banner;
  return backend === "ddagrab" ? (watch.outputAt() ?? spawnedAt) : spawnedAt;
}

/**
 * Keep the record consistent when the child exits. A pause's exit is not the
 * end; any other exit ends the session (the event log converts). A deliberate
 * stop records its own final state; only an exit nobody asked for is
 * classified here: non-zero is a crash, a clean one the maxDurationSec cap or
 * the recorded window closing (#240). A segmented recording that ends on its
 * own is joined here, since no stop_recording will do it. The exit of a child
 * that is no longer the session's attached capture changes nothing (#252).
 */
export function attachExitHandler(
  store: SessionStore,
  id: string,
  child: ChildProcess,
  opts: { backend: CaptureBackend; maxDurationSec: number; spawnedAt: number; watch: CaptureWatch },
): void {
  child.on("exit", (code) => {
    const attached = store.getChild(id);
    if (attached && attached !== child) return;
    store.detachChild(id, child);
    // Add this part's frame counts to the session's (#464): a paused
    // recording's parts each run their own capture.
    const part = opts.watch.stats();
    const before = store.get(id);
    if (part && before) {
      const sum = before.captureStats ?? { frames: 0, dropped: 0, duplicated: 0 };
      store.tryUpdate(id, { captureStats: { frames: sum.frames + part.frames, dropped: sum.dropped + part.dropped, duplicated: sum.duplicated + part.duplicated } });
    }
    if (store.quitReason(id) !== "pause") store.endSession(id);
    const cur = store.get(id);
    if (!cur || cur.status !== "recording" || store.isStopping(id)) return;
    const verdict = classifyUnrequestedExit({
      code,
      backend: opts.backend,
      maxDurationSec: opts.maxDurationSec,
      elapsedMs: Date.now() - opts.spawnedAt,
    });
    logMessage(
      verdict.status === "failed" ? "error" : "notice",
      verdict.status === "failed"
        ? `Recording ${id} failed: the recorder exited with code ${code}.`
        : `Recording ${id} ended on its own (${verdict.endReason}).`,
      { sessionId: id, ...verdict },
    );
    store.tryUpdate(id, {
      ...verdict,
      stoppedAt: new Date().toISOString(),
      ...(verdict.status === "failed"
        ? { error: `${opts.backend === "wgc" ? "The window recorder" : "ffmpeg"} exited with code ${code}:\n${tailLines(opts.watch)}` }
        : {}),
    });
    if (cur.segments && (cur.segments.parts.length > 0 || cur.webcam)) {
      trackSelfJoin(
        finalizeSegments(store, cur).catch((err: unknown) => {
          process.stderr.write(`Joining ${id}'s segments failed: ${errorMessage(err)}\n`);
        }),
      );
    } else {
      // No stop_recording will probe it, so record the length here (#344):
      // stop_recording and the CLI's --last window read durationSec.
      trackSelfJoin(
        probeEnded(store, cur).catch((err: unknown) => {
          process.stderr.write(`Reading ${id}'s duration failed: ${errorMessage(err)}\n`);
        }),
      );
    }
  });
}

/** Joins and probes started when a recording ended on its own, which
 * shutdown waits for (#636): no stop_recording is coming to finish them. */
const selfJoins = new Set<Promise<void>>();

/** Exported for tests. */
export function trackSelfJoin(work: Promise<void>): void {
  selfJoins.add(work);
  void work.finally(() => selfJoins.delete(work));
}

/** Resolves true once every self-started join has finished, or false after
 * `timeoutMs` with some still running. */
export async function selfJoinsSettled(timeoutMs: number): Promise<boolean> {
  if (selfJoins.size === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), timeoutMs)));
  try {
    return await Promise.race([Promise.allSettled([...selfJoins]).then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeEnded(store: SessionStore, record: SessionRecord): Promise<void> {
  const { ffprobe } = requireFfmpeg();
  const durationSec = await probeDuration(record.outputPath, { ffprobe });
  if (durationSec !== null) store.tryUpdate(record.id, { durationSec });
}

async function finalizeSegments(store: SessionStore, record: SessionRecord): Promise<void> {
  const tools = requireFfmpeg();
  await store.whenFinalized(record.id);
  const { patch, error } = await joinSegments(record, tools);
  const durationSec = await probeDuration(record.outputPath, { ffprobe: tools.ffprobe });
  store.tryUpdate(record.id, { ...patch, durationSec: durationSec ?? undefined, ...(error ? { error } : {}) });
}

/**
 * Start the next segment of a paused recording (#200) with the settings it
 * was started with. The video clock picks up where the last segment ended.
 * On failure the session stays paused. A second resume while one is starting
 * joins it, so two captures never write the same segment; one during a pause
 * or stop is rejected (#252).
 */
export function resumeSession(
  store: SessionStore,
  record: SessionRecord,
  ffmpeg: string,
): Promise<{ record: SessionRecord; recordedSec: number; capSec: number }> {
  return withSessionOp(store, record.id, "resume", () => runResume(store, store.get(record.id) ?? record, ffmpeg));
}

async function runResume(
  store: SessionStore,
  record: SessionRecord,
  ffmpeg: string,
): Promise<{ record: SessionRecord; recordedSec: number; capSec: number }> {
  const blocker = resumeBlocker(record, store.ownsPaused(record.id));
  if (blocker) throw new ScreencastError(`Cannot resume ${record.id}: ${blocker}.`);
  const seg = record.segments!;
  const capture = record.capture!;
  // The capture writes here (with -y): a local path only.
  assertLocalPath(record.outputPath, "The recording's output");
  const backend: CaptureBackend = record.backend ?? "gdigrab";
  const done = recordedSec(seg.parts);
  const capSec = remainingCapSec(record.maxDurationSec, done);
  const index = seg.parts.length;
  const path = partPath(record.outputPath, index);
  const webcamPath = capture.webcam ? webcamPartPath(record.outputPath, index) : undefined;
  if (index > 0 || webcamPath) mkdirSync(partsDir(record.outputPath), { recursive: true });
  const args = buildCaptureArgs(capture.target, {
    ...capture.opts,
    output: path,
    maxDurationSec: capSec,
    ...(capture.webcam && webcamPath ? { webcam: { ...capture.webcam, output: webcamPath } } : {}),
  });
  const spawnedAt = Date.now();
  // A wgc session resumes with a new recorder on the same window (#316).
  const child = capture.wgc
    ? spawnWgcRecorder({ ffmpeg, ...capture.wgc, output: path, maxDurationSec: capSec })
    : spawn(ffmpeg, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  const watch = watchStderr(child, record.id);
  // Remove what this attempt wrote, never a file another live capture of the
  // session is writing (#252).
  const cleanup = () => {
    const other = store.getChild(record.id);
    if (other && other !== child) return;
    if (index > 0) rmSync(path, { force: true });
    if (webcamPath) rmSync(webcamPath, { force: true });
  };
  if ((await settleCapture(child, watch, backend)) === "exited") {
    cleanup();
    const who = capture.wgc ? "the window recorder" : "ffmpeg";
    throw new ScreencastError(`Resume failed (${who} exited immediately); the recording stays paused:\n${tailLines(watch)}`);
  }
  const startMs = captureStartMs(watch, backend, spawnedAt);
  const camStart = webcamPath ? parseCaptureStart(watch.head(), capture.opts.audio ? 2 : 1) : null;
  store.attachChild(record.id, child);
  const abandon = () => {
    store.detachChild(record.id, child);
    if (child.pid !== undefined) killPid(child.pid);
    cleanup();
  };
  let updated: SessionRecord | undefined;
  try {
    updated = store.update(record.id, {
      status: "recording",
      pid: child.pid ?? null,
      pidSpawnedAt: spawnedAt,
      // now - videoStartMs stays the video time across the pause (#174).
      videoStartMs: startMs - done * 1000,
      segments: {
        parts: seg.parts,
        current: { path, startMs, ...(webcamPath ? { webcamPath, ...(camStart !== null ? { webcamStartMs: camStart } : {}) } : {}) },
      },
    });
  } catch (err) {
    abandon();
    throw new ScreencastError(`Resume stopped: the session registry could not be written (${errorMessage(err)}).`);
  }
  if (!updated) {
    abandon();
    throw new ScreencastError(`No session with id "${record.id}".`);
  }
  store.clearPaused(record.id);
  attachExitHandler(store, record.id, child, { backend, maxDurationSec: capSec, spawnedAt, watch });
  return { record: updated, recordedSec: done, capSec };
}
