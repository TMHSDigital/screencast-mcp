/**
 * Looking around a marker (#590): sample_frames, contact_sheet, read_events
 * and find_text take a marker label instead of seconds, resolved the way
 * trim and bug_report resolve one (case and outer spaces ignored).
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { markersOrChapters, markerTime, type Marker } from "./chapters.js";
import { DEFAULT_MARKER_AFTER_SEC, DEFAULT_MARKER_BEFORE_SEC } from "./bugReport.js";
import type { SessionStore } from "./sessions.js";

/** The fields a look tool adds for it. */
export const lookMarkerFields = {
  marker: z.string().min(1).optional().describe("Look around this marker instead of start/end."),
  before: z.number().nonnegative().optional().describe(`With marker: seconds before it (default ${DEFAULT_MARKER_BEFORE_SEC}).`),
  after: z.number().nonnegative().optional().describe(`With marker: seconds after it (default ${DEFAULT_MARKER_AFTER_SEC}).`),
};

/** A session's markers, or a file's (its sidecar or embedded chapters). */
export async function lookMarkers(store: SessionStore, src: { sessionId?: string; input?: string }, signal?: AbortSignal): Promise<readonly Marker[]> {
  if (src.sessionId !== undefined) {
    const record = store.get(src.sessionId);
    if (!record) throw new ScreencastError(`No session with id "${src.sessionId}".`);
    return record.markers ?? [];
  }
  if (src.input !== undefined) return (await markersOrChapters(src.input, signal)).markers;
  return [];
}

/** The marker's time on the recording's clock, or undefined without one. */
export async function lookMarkerTime(
  store: SessionStore,
  args: { sessionId?: string; input?: string; marker?: string },
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (args.marker === undefined) return undefined;
  return markerTime(await lookMarkers(store, args, signal), args.marker);
}

/** start/end around a marker (#590), or the caller's own start/end. */
export async function lookWindowArgs<T extends { sessionId?: string; input?: string; marker?: string; before?: number; after?: number }>(
  store: SessionStore,
  args: T,
  range: { start: "start" | "from"; end: "end" | "to" },
  signal?: AbortSignal,
): Promise<T> {
  const a = args as T & Record<string, unknown>;
  if (args.marker === undefined) {
    if (args.before !== undefined || args.after !== undefined) throw new ScreencastError("before and after go with marker.");
    return args;
  }
  if (a[range.start] !== undefined || a[range.end] !== undefined) throw new ScreencastError(`Give marker or ${range.start}/${range.end}, not both.`);
  const t = (await lookMarkerTime(store, args, signal))!;
  return {
    ...args,
    [range.start]: Math.max(0, Math.round((t - (args.before ?? DEFAULT_MARKER_BEFORE_SEC)) * 1000) / 1000),
    [range.end]: Math.round((t + (args.after ?? DEFAULT_MARKER_AFTER_SEC)) * 1000) / 1000,
  };
}
