/**
 * Add a marker to a session (#174), shared by add_marker and the recording
 * hotkey (#337): at a given video second, or "now" while it records (the
 * pause point while it is paused, #200).
 */
import { errorMessage, ScreencastError } from "./errors.js";
import { editMarker, insertMarker, markerTimeSec, markersPath, writeMarkers, type Marker, type MarkerEdit } from "./chapters.js";
import { recordedSec } from "./pause.js";
import type { SessionStore } from "./sessions.js";

interface SessionMarkerResult {
  t: number;
  count: number;
  markersPath: string;
  live: boolean;
  warning?: string;
}

/** Rename, move or remove one of a session's markers (#466), in the session
 * record and its sidecar, so the two keep agreeing. */
export function editSessionMarker(store: SessionStore, sessionId: string, edit: MarkerEdit): SessionMarkerResult & { markers: Marker[] } {
  const record = store.get(sessionId);
  if (!record) throw new ScreencastError(`No session with id "${sessionId}".`);
  if (edit.action === "move" && record.durationSec != null && edit.t > record.durationSec) {
    throw new ScreencastError(`at ${edit.t}s is past the end of the recording (${record.durationSec}s).`);
  }
  // Edited from the registry's current list at write time, so a marker
  // another instance added meanwhile is kept (#628).
  const saved = store.mutate(sessionId, (cur) => ({ markers: editMarker(cur.markers ?? [], edit) }));
  const markers = saved?.markers ?? editMarker(record.markers ?? [], edit);
  let sidecar = markersPath(record.outputPath);
  let warning: string | undefined;
  try {
    sidecar = writeMarkers(record.outputPath, markers, sessionId);
  } catch (err) {
    warning = `Saved in the session, but the sidecar ${sidecar} could not be written: ${errorMessage(err)}`;
  }
  return {
    t: edit.action === "move" ? edit.t : 0,
    count: markers.length,
    markersPath: sidecar,
    live: record.status === "recording" || record.status === "paused",
    markers,
    ...(warning ? { warning } : {}),
  };
}

export function addSessionMarker(store: SessionStore, sessionId: string, label: string, at?: number): SessionMarkerResult {
  const record = store.get(sessionId);
  if (!record) throw new ScreencastError(`No session with id "${sessionId}".`);
  let t = at;
  if (t === undefined && record.status === "paused") {
    t = recordedSec(record.segments?.parts ?? []);
  } else if (t === undefined) {
    if (record.status !== "recording") {
      throw new ScreencastError(
        `Session "${sessionId}" is ${record.status}, so there is no "now" to mark.`,
        "Pass at (video seconds) to mark a stopped recording.",
      );
    }
    // A stop or pause that has quit the capture is still finishing: the
    // video ends where it was told to stop, so "now" is no later (#634).
    t = markerTimeSec(record.videoStartMs ?? Date.parse(record.startedAt), Math.min(Date.now(), store.quitStartedAt(sessionId) ?? Infinity));
  } else if (record.durationSec != null && t > record.durationSec) {
    throw new ScreencastError(`at ${t}s is past the end of the recording (${record.durationSec}s).`);
  }
  const marker: Marker = { t, label, at: new Date().toISOString() };
  // Inserted into the registry's current list at write time, under its lock,
  // so a marker another instance added meanwhile is kept (#628); other fields
  // merge field by field as before (#235).
  const saved = store.mutate(sessionId, (cur) => ({ markers: insertMarker(cur.markers ?? [], marker) }));
  const markers = saved?.markers ?? insertMarker(record.markers ?? [], marker);
  let sidecar = markersPath(record.outputPath);
  let warning: string | undefined;
  try {
    sidecar = writeMarkers(record.outputPath, markers, sessionId);
  } catch (err) {
    warning = `Saved in the session, but the sidecar ${sidecar} could not be written: ${errorMessage(err)}`;
  }
  return {
    t,
    count: markers.length,
    markersPath: sidecar,
    live: record.status === "recording" || record.status === "paused",
    ...(warning ? { warning } : {}),
  };
}
