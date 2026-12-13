/**
 * What runs beside a live recording session (#480, moved from
 * tools/startRecording.ts): the trackers that finish its sidecars (event log,
 * perf, app logs, restore markers), its hotkeys, and the OCR watchers behind
 * stopWhen and saveWhen. Each takes the store and the session id, so it can be
 * tested with a fake store and child.
 */
import { type ChildProcess } from "node:child_process";
import { type CaptureBackend } from "./startPlan.js";
import { type WindowBounds } from "./windows.js";
import { findWindow } from "./windowWait.js";
import { errorMessage } from "./errors.js";
import { probeDuration, requireFfmpeg } from "./ffmpeg.js";
import { stopSession } from "./lifecycle.js";
import { addSessionMarker } from "./sessionMarker.js";
import { resolveCaptureTarget } from "./resolveTarget.js";
import { WGC_RESTORED_LINE } from "./wgc.js";
import { type SessionStore } from "./sessions.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { captureStill } from "./still.js";
import { readFrames } from "./ocrScan.js";
import { findMatches } from "./ocr.js";
import { contentGate, repeatOnSeen, waitForConditions, ARM_POLL_MS, ARM_MAX_FAILURES, DEFAULT_AUTO_SAVES, DEFAULT_POST_ROLL_SEC } from "./triggers.js";
import { LogTailer, convertLogLines, formatLogsJsonl, logsPath } from "./logTail.js";
import { PerfSampler, convertPerfSamples, formatPerfJsonl, perfPath, summarizePerf } from "./perf.js";
import { eventClock } from "./pause.js";
import { basename, join } from "node:path";
import { REPLAY_EVENT_SLACK_SEC, saveReplay } from "./replay.js";
import { registerReplayExtras } from "./replayExtras.js";
import { editOutput } from "./editTool.js";
import { logMessage } from "./logging.js";
import { MAX_LABEL } from "./chapters.js";
import { eventPaths, prepareEventPaths, stopEventLogger, summarizeEvents, writeEventsFile, type CaptureFrame, type HotkeyAction, type KeyMode } from "./events.js";

/** start_recording's saveWhen (#356). */
interface SaveWhen {
  text: string;
  lastSec?: number;
  postRollSec?: number;
  maxSaves?: number;
}

/** True when `text` is on the target now (one OCR read). A watcher on a WGC
 * recording reads through WGC too (#388), so it sees what the video shows even
 * when the window is covered or on another desktop, not what covers it. */
export async function textOnTarget(
  target: string,
  exactTitle: boolean | undefined,
  text: string,
  backend?: CaptureBackend,
  gate?: ReturnType<typeof contentGate<boolean>>,
): Promise<boolean> {
  const wgc = backend === "wgc";
  const resolved = await resolveCaptureTarget(target, { exactTitle, ...(wgc && { backend: "wgc" as const }) });
  const work = mkdtempSync(join(tmpdir(), "screencast-trigger-"));
  try {
    const shot = join(work, "t.png");
    await captureStill(resolved, shot, wgc ? "wgc" : "gdigrab");
    const ocr = async () => {
      const [frame] = await readFrames([shot], work);
      return !!frame && findMatches(frame.lines, text).length > 0;
    };
    return gate ? await gate(readFileSync(shot), ocr) : await ocr();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A polling check for text on a target that OCRs only when the capture
 * changed since the last poll (#470): a static screen costs one still. */
export function textWatcher(target: string, exactTitle: boolean | undefined, text: string, backend?: CaptureBackend): () => Promise<boolean> {
  const gate = contentGate<boolean>();
  return () => textOnTarget(target, exactTitle, text, backend, gate);
}

/** True when the window: target exists now. A minimized window exists too:
 * resolving it throws only because it cannot be captured as it is (#485). */
export async function windowExists(target: string): Promise<boolean> {
  return (await findWindow(target)) !== null;
}


/** The event log converts when the capture ends, not at a pause; paused
 * stretches are cut out of its clock (#200). A replay session's raw log stays
 * in its buffer for save_replay to slice (#197). */
export function trackEventLog(
  store: SessionStore,
  id: string,
  o: { logger: ChildProcess; evPaths: { raw: string; jsonl: string }; keyMode: KeyMode; startMs: number; frame: CaptureFrame | null; replay: unknown; child: ChildProcess },
): void {
  if (o.replay) {
    const exited = new Promise<void>((resolve) => o.child.once("exit", () => resolve()));
    store.trackFinalizer(id, exited.then(() => stopEventLogger(o.logger)));
    return;
  }
  const frame = o.frame;
  if (!frame) return;
  store.trackFinalizer(
    id,
    store.sessionEnded(id)
      .then(async () => {
        await stopEventLogger(o.logger);
        try {
          const clock = eventClock(store.get(id)?.segments, o.startMs, Date.now());
          const events = writeEventsFile(o.evPaths, { ...clock, frame });
          store.tryUpdate(id, { events: { path: o.evPaths.jsonl, keys: o.keyMode, count: events.length, summary: summarizeEvents(events) } });
        } catch (err) {
          store.tryUpdate(id, { events: { path: o.evPaths.jsonl, keys: o.keyMode, error: errorMessage(err) } });
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(`Event log for ${id} failed: ${errorMessage(err)}\n`);
      }),
  );
}

/** A wgc recorder restores the window when the user minimizes it;
 * each restore is marked, so the held frames before it are easy to find. */
export function markRestores(store: SessionStore, id: string, child: ChildProcess): void {
  let buf = "";
  child.stderr?.on("data", (d: Buffer) => {
    buf = (buf + d.toString()).slice(-4096);
    let i: number;
    while ((i = buf.indexOf(WGC_RESTORED_LINE)) >= 0) {
      buf = buf.slice(i + WGC_RESTORED_LINE.length);
      try {
        addSessionMarker(store, id, "Window restored from minimized");
      } catch {
        /* the session may be ending */
      }
    }
  });
}

/** Performance track (#335): from now until the session ends. Exported for
 * tests (#484). */
export function trackPerf(store: SessionStore, id: string, o: { output: string; startMs: number; window?: WindowBounds; replaySec?: number }): void {
  const sampler = new PerfSampler(o.window?.pid);
  sampler.start();
  // A replay buffer keeps only its window, and save_replay reads it (#563).
  if (o.replaySec !== undefined) {
    sampler.keepFor((o.replaySec + REPLAY_EVENT_SLACK_SEC) * 1000);
    registerReplayExtras(id, { startMs: o.startMs, perf: () => sampler.snapshot() });
    // stop_recording writes the saved clip's samples; this only stops the sampler.
    store.trackFinalizer(id, store.sessionEnded(id).then(() => void sampler.stop()));
    return;
  }
  const path = perfPath(o.output);
  store.tryUpdate(id, { perf: { path } });
  store.trackFinalizer(
    id,
    store.sessionEnded(id).then(async () => {
      try {
        const samples = convertPerfSamples(sampler.stop(), eventClock(store.get(id)?.segments, o.startMs, Date.now()));
        writeFileSync(path, formatPerfJsonl(samples));
        const proc = o.window?.pid !== undefined ? { pid: o.window.pid, ...(o.window.exe ? { exe: o.window.exe } : {}) } : undefined;
        store.tryUpdate(id, { perf: { path, summary: summarizePerf(samples, proc) } });
      } catch (err) {
        sampler.stop();
        store.tryUpdate(id, { perf: { path, error: errorMessage(err) } });
      }
    }),
  );
}

/** App logs (#334): follow from the marks until the session ends. Exported
 * for tests (#484). */
export function trackLogs(
  store: SessionStore,
  id: string,
  o: { tailer: Pick<LogTailer, "follow" | "stop"> & Partial<Pick<LogTailer, "snapshot">>; logs: Array<{ path: string; label?: string }>; output: string; startMs: number; replay?: boolean },
): void {
  o.tailer.follow();
  const snapshot = o.tailer.snapshot?.bind(o.tailer);
  if (o.replay && snapshot) {
    registerReplayExtras(id, { startMs: o.startMs, logs: () => snapshot() });
    store.tryUpdate(id, { logs: { path: logsPath(o.output), sources: o.logs.map((l) => l.label ?? basename(l.path)) } });
    // stop_recording writes the saved clip's lines; this only stops the tailer.
    store.trackFinalizer(id, store.sessionEnded(id).then(async () => void (await o.tailer.stop())));
    return;
  }
  const path = logsPath(o.output);
  const sources = o.logs.map((l) => l.label ?? basename(l.path));
  store.tryUpdate(id, { logs: { path, sources } });
  store.trackFinalizer(
    id,
    store.sessionEnded(id).then(async () => {
      try {
        const lines = convertLogLines(await o.tailer.stop(), eventClock(store.get(id)?.segments, o.startMs, Date.now()));
        writeFileSync(path, formatLogsJsonl(lines));
        store.tryUpdate(id, { logs: { path, sources, count: lines.length, errors: lines.filter((l) => l.level === "error").length } });
      } catch (err) {
        store.tryUpdate(id, { logs: { path, sources, error: errorMessage(err) } });
      }
    }),
  );
}

/** Stop a session the way stop_recording does, from a hotkey or a trigger. */
function stopFromWatcher(store: SessionStore, id: string, why: string): void {
  const cur = store.get(id);
  if (!cur || (cur.status !== "recording" && cur.status !== "paused")) return;
  const { ffprobe } = requireFfmpeg();
  stopSession(store, cur, { reason: "stopped", probe: (path) => probeDuration(path, { ffprobe }) }).catch((err: unknown) =>
    process.stderr.write(`${why} stop for ${id} failed: ${errorMessage(err)}\n`),
  );
}

/** Hotkeys (#337): M adds a marker, S stops. Exported for tests (#484). */
export function hotkeyHandler(store: SessionStore, id: string): (action: HotkeyAction) => void {
  return (action) => {
    const cur = store.get(id);
    if (!cur || (cur.status !== "recording" && cur.status !== "paused")) return;
    if (action === "stop") return stopFromWatcher(store, id, "Hotkey");
    try {
      addSessionMarker(store, id, "hotkey");
    } catch (err) {
      process.stderr.write(`Hotkey marker for ${id} failed: ${errorMessage(err)}\n`);
    }
  };
}

/** A watcher's error reporter (#571): after ARM_MAX_FAILURES failing polls in
 * a row, record the error on the session and log it once; a later success
 * and a new run of failures report again. Exported for tests. */
export function watchErrorReporter(store: SessionStore, id: string, what: string): (err: unknown, inARow: number) => void {
  return (err, inARow) => {
    if (inARow !== ARM_MAX_FAILURES) return;
    const message = `${what} could not check the screen ${inARow} times in a row: ${errorMessage(err)}`;
    store.tryUpdate(id, { watchError: message });
    logMessage("warning", `Recording ${id}: ${message}`, { sessionId: id });
  };
}

/** stopWhen (#336): stop once the text is on target; ends with the session. */
export function watchStopWhen(store: SessionStore, id: string, o: { target: string; exactTitle?: boolean; text: string; backend: CaptureBackend }): void {
  const done = new AbortController();
  void store.sessionEnded(id).then(() => done.abort());
  const seen = textWatcher(o.target, o.exactTitle, o.text, o.backend);
  void waitForConditions({
    // Nothing is captured or read while the recording is paused.
    checks: [async () => (store.get(id)?.status === "paused" ? false : seen())],
    timeoutMs: Number.POSITIVE_INFINITY,
    intervalMs: ARM_POLL_MS,
    signal: done.signal,
    // It keeps trying, but says so when the check itself keeps failing (#571).
    onError: watchErrorReporter(store, id, "stopWhen"),
  }).then((outcome) => {
    if (outcome === "met") stopFromWatcher(store, id, "stopWhen");
  });
}

/** saveWhen (#356): on a replay buffer, save a clip each time the text
 * shows, after a post-roll, then wait for it to go before re-arming. Each
 * save is a marker and an autoSaves entry, so subscribers hear about it.
 * Exported for tests (#484), which shorten the poll with `intervalMs`. */
export function watchSaveWhen(store: SessionStore, id: string, o: { target: string; exactTitle?: boolean; when: SaveWhen; intervalMs?: number }): void {
  const done = new AbortController();
  void store.sessionEnded(id).then(() => done.abort());
  const save = async (): Promise<boolean> => {
    const cur = store.get(id);
    if (!cur?.replay || cur.status !== "recording") return false;
    const at = new Date().toISOString();
    try {
      const { ffmpeg, ffprobe } = requireFfmpeg();
      const output = editOutput(undefined, "replay", ".mp4", { dir: "recordings", anyContainer: true });
      if (cur.replay.events) prepareEventPaths(eventPaths(output));
      const lastSec = Math.min(o.when.lastSec ?? cur.replay.bufferSec, cur.replay.bufferSec);
      const res = await saveReplay(cur.replay, { ffmpeg, ffprobe, lastSec, output, quality: cur.quality, live: true, signal: done.signal });
      addSessionMarker(store, id, `saveWhen: ${o.when.text}`.slice(0, MAX_LABEL));
      store.tryUpdate(id, { autoSaves: [...(store.get(id)?.autoSaves ?? []), { at, outputPath: output, durationSec: res.durationSec }] });
      logMessage("info", `saveWhen saved ${res.durationSec}s of replay ${id} to ${output}.`, { sessionId: id, outputPath: output });
    } catch (err) {
      if (done.signal.aborted) return false;
      store.tryUpdate(id, { autoSaves: [...(store.get(id)?.autoSaves ?? []), { at, error: errorMessage(err) }] });
    }
    return true;
  };
  void repeatOnSeen({
    seen: textWatcher(o.target, o.exactTitle, o.when.text),
    act: save,
    max: o.when.maxSaves ?? DEFAULT_AUTO_SAVES,
    postRollMs: (o.when.postRollSec ?? DEFAULT_POST_ROLL_SEC) * 1000,
    intervalMs: o.intervalMs ?? ARM_POLL_MS,
    signal: done.signal,
    onError: watchErrorReporter(store, id, "saveWhen"),
  });
}
