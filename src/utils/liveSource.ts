/**
 * A look at a recording while it runs (#527). Recordings are fragmented MP4
 * (FRAGMENTED_MP4), so the part ffmpeg has already flushed can be read before
 * the file is finished. A running session's file is copied to a private temp
 * folder first, so the reader never holds the file the recorder writes, and
 * sees one consistent prefix of it. A look defaults to its last
 * LIVE_LAST_SEC seconds. After a pause, only the part since the last resume
 * is in the file being written.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreencastError } from "./errors.js";
import { probeMedia } from "./ffmpeg.js";
import { assertInputAllowed } from "./paths.js";
import { resolveSession } from "./sessionSource.js";
import { convertEvents, type InputEvent } from "./events.js";
import { eventClock } from "./pause.js";
import type { SessionRecord, SessionStore } from "./sessions.js";

/** Seconds a look at a running recording covers when no start/end is given. */
export const LIVE_LAST_SEC = 30;

const running = (r: SessionRecord) => r.status === "recording" || r.status === "paused";

interface LookSource {
  /** The file to read: the input, a finished session's recording, or a running one's copy. */
  input: string;
  start?: number;
  end?: number;
  /** Set for a running session. */
  live?: { sessionId: string; recordedSec: number; note?: string };
  /** Removes a running session's copy. */
  cleanup: () => void;
}

/** The file part a running session's recorder is writing now (or, paused,
 * the last one it finished). Pure. */
export function liveFile(record: SessionRecord): { path: string; partial: boolean } {
  const seg = record.segments;
  if (seg?.current) return { path: seg.current.path, partial: seg.parts.length > 0 };
  const last = seg?.parts[seg.parts.length - 1];
  if (last) return { path: last.path, partial: seg!.parts.length > 1 };
  return { path: record.outputPath, partial: false };
}

/** `input` or `sessionId` (exactly one) as a file to look at, with the window
 * a running session defaults to. */
export async function lookSource(
  store: SessionStore,
  args: { input?: string; sessionId?: string; start?: number; end?: number },
): Promise<LookSource> {
  if ((args.input === undefined) === (args.sessionId === undefined)) {
    throw new ScreencastError("Provide exactly one of: input (a video path) or sessionId.");
  }
  const none = () => {};
  if (args.input !== undefined) return { input: args.input, start: args.start, end: args.end, cleanup: none };
  const record = store.get(args.sessionId!);
  if (!record) throw new ScreencastError(`No session with id "${args.sessionId}".`);
  if (!running(record)) {
    const done = await resolveSession(store, record.id);
    // The registry is not the caller's argument, so its paths get the same check an input does.
    assertInputAllowed(done.outputPath, "The session's recording");
    return { input: done.outputPath, start: args.start, end: args.end, cleanup: none };
  }
  if (record.replay) {
    throw new ScreencastError("A replay-buffer recording keeps no single file to look at while it runs.", "save_replay writes its last seconds to a file.");
  }
  const file = liveFile(record);
  assertInputAllowed(file.path, "The session's recording");
  if (!existsSync(file.path)) throw new ScreencastError(`The running recording has written nothing yet: ${file.path}`, "Wait a few seconds and try again.");
  const dir = mkdtempSync(join(tmpdir(), "screencast-live-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const copy = join(dir, "live.mp4");
    // On the thread pool: a long recording is gigabytes, and a sync copy
    // froze the server for every other call while it ran (#572).
    await copyFile(file.path, copy);
    // ffmpeg writes through a buffer, so the first second or so may not be on disk yet.
    const recordedSec = await probeMedia(copy).then((i) => i.durationSec, () => null);
    if (!recordedSec) throw new ScreencastError("The running recording has no readable video yet.", "Wait a few seconds and try again.");
    const defaulted = args.start === undefined && args.end === undefined;
    return {
      input: copy,
      start: defaulted ? Math.max(0, Math.round((recordedSec - LIVE_LAST_SEC) * 1000) / 1000) : args.start,
      end: args.end,
      live: {
        sessionId: record.id,
        recordedSec,
        ...(file.partial ? { note: "The recording was paused: this covers only the part since the last resume, on that part's clock." } : {}),
      },
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** A running session's input events so far, converted from the raw log the
 * way stop_recording does (#527). */
export function liveEvents(record: SessionRecord, nowMs = Date.now()): InputEvent[] {
  const ev = record.events;
  if (!ev?.raw || !ev.frame) throw new ScreencastError(`Session "${record.id}" has no live event log to read.`, "It was recorded without events: true, or by an older version.");
  assertInputAllowed(ev.raw, "The session's event log");
  const raw = existsSync(ev.raw) ? readFileSync(ev.raw, "utf8") : "";
  return convertEvents(raw, { ...eventClock(record.segments, record.videoStartMs ?? Date.parse(record.startedAt), nowMs), frame: ev.frame });
}

export { running as isRunning };
