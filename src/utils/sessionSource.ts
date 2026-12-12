/**
 * The one way a tool turns `{ input?, sessionId? }` into a recording on disk
 * (#395). A sessionId must name a stopped session; resolution waits for its
 * sidecar finalizers (the event log, app logs, perf samples finish after
 * ffmpeg exits) and checks the file exists, so a tool called right after a
 * recording ends never reads a half-written sidecar.
 */
import { existsSync } from "node:fs";
import { ScreencastError } from "./errors.js";
import { assertInputAllowed } from "./paths.js";
import { eventPaths } from "./events.js";
import { readMarkers, type Marker } from "./chapters.js";
import type { SessionRecord, SessionStore } from "./sessions.js";

interface SessionMedia {
  /** The recording to read: `input` when given, else the session's file. */
  path: string;
  /** Its event log, when one exists. */
  eventsPath: string | null;
  /** Its markers: the session's own, else the sidecar next to `path`. */
  markers: Marker[];
  /** The session, when `sessionId` was given. */
  record?: SessionRecord;
}

/** A stopped, finalized session by id. Throws with the shared wording when it
 * is unknown, still running, or its recording is gone. */
export async function resolveSession(store: SessionStore, sessionId: string): Promise<SessionRecord> {
  const record = store.get(sessionId);
  if (!record) throw new ScreencastError(`No session with id "${sessionId}".`);
  if (record.status === "recording" || record.status === "paused") {
    throw new ScreencastError("The recording is still running; stop_recording it first.");
  }
  await store.whenFinalized(record.id);
  // The registry is a file, not the caller: its paths get an input's checks.
  assertInputAllowed(record.outputPath, "The session's recording");
  if (!existsSync(record.outputPath)) throw new ScreencastError(`The session's recording is missing: ${record.outputPath}`);
  return record;
}

/**
 * A recording from a file path or a stopped session's id. By default exactly
 * one must be given; with `allowBoth`, `input` names the file and the session
 * still supplies its record (chapters reads a session's markers onto an edit).
 */
export async function resolveSessionMedia(
  store: SessionStore,
  args: { input?: string; sessionId?: string },
  opts: { allowBoth?: boolean } = {},
): Promise<SessionMedia> {
  const hasInput = args.input !== undefined;
  const hasSession = args.sessionId !== undefined;
  if (!hasInput && !hasSession) throw new ScreencastError("Provide input (a recording path) or sessionId.");
  if (hasInput && hasSession && !opts.allowBoth) {
    throw new ScreencastError("Provide exactly one of: input (a recording path) or sessionId.");
  }
  const record = hasSession ? await resolveSession(store, args.sessionId!) : undefined;
  if (hasInput) {
    const path = args.input!;
    if (!existsSync(path)) throw new ScreencastError(`Input file not found: ${path}`);
    const { jsonl } = eventPaths(path);
    return { path, eventsPath: existsSync(jsonl) ? jsonl : null, markers: readMarkers(path), ...(record ? { record } : {}) };
  }
  const events = record!.events?.path;
  if (events) assertInputAllowed(events, "The session's event log");
  return {
    path: record!.outputPath,
    eventsPath: events && existsSync(events) ? events : null,
    markers: record!.markers?.length ? record!.markers : readMarkers(record!.outputPath),
    record: record!,
  };
}
