/**
 * Sidecar names (#394). A recording's event log, markers, perf track and app
 * log are keyed on its full file name, as the index is (#255): `demo.mp4` ->
 * `demo.mp4.events.jsonl`, `demo.mp4.markers.json`, `demo.mp4.perf.jsonl`,
 * `demo.mp4.logs.jsonl`, so `demo.mp4` and `demo.mkv` in one folder have their
 * own. Before, they were keyed on the name without its extension
 * (`demo.events.jsonl`); those are still read when the full-name file is not
 * there. The index (#255) and the edit spec are keyed on the full name too.
 * The transcript (`demo.srt`, the name players look for) and the timeline
 * spec stay keyed on the stem; the pre-#255 index was too (#482).
 */
import { existsSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

/** A sidecar name ending. */
export type SidecarKind =
  | "events.jsonl"
  | "events.raw"
  | "markers.json"
  | "perf.jsonl"
  | "logs.jsonl"
  | "index.json"
  | "timeline.json"
  | "edit.json"
  | "srt";

/** The kinds appended to the video's full file name. */
export const FULL_NAME_KINDS: ReadonlySet<SidecarKind> = new Set(["events.jsonl", "events.raw", "markers.json", "perf.jsonl", "logs.jsonl", "index.json", "edit.json"]);

/** Media a folder can hold next to a recording, sharing its stem-keyed
 * sidecars when the base name matches (an export, a second container). One
 * list for "is there another media file with this base name" (#482). */
export const MEDIA_EXT = /\.(mp4|m4v|mkv|mov|webm|avi|wmv|flv|ts|mpg|mpeg|gif|webp)$/i;

/** Folder for a paused recording's later segments and raw webcam parts. Pure. */
export function partsDir(output: string): string {
  return `${output}.parts`;
}

/** The aligned camera sidecar next to the recording: rec.mp4 -> rec.webcam.mp4. Pure. */
export function webcamOutputPath(output: string): string {
  const ext = extname(output);
  return join(dirname(output), `${basename(output, ext)}.webcam.mp4`);
}

/** A file whose appearance asks a running recorder (or helper) to finish:
 * `<path>.stop`, next to what it writes. Pure. */
export function stopFilePath(path: string): string {
  return `${path}.stop`;
}

/** `path` without its extension (the last `.xxx` of the file name). */
export function stripExt(path: string): string {
  return path.replace(/\.[^./\\]+$/, "");
}

/** The name the `kind` sidecar had when every kind was keyed on the stem:
 * `<video without extension>.<kind>`. Pure. */
export function legacySidecarPath(video: string, kind: SidecarKind): string {
  return `${stripExt(video)}.${kind}`;
}

/** Where the `kind` sidecar of `video` is written: `<video>.<kind>` for the
 * full-name kinds, `<video without extension>.<kind>` for the rest. Pure. */
export function sidecarPath(video: string, kind: SidecarKind): string {
  return FULL_NAME_KINDS.has(kind) ? `${video}.${kind}` : legacySidecarPath(video, kind);
}

/** The `kind` sidecar of `video` to read, or to keep writing: its own name,
 * unless only the stem-keyed one from before exists (a recording made by an
 * earlier version, or a log a caller wrote under the old name). */
export function existingSidecarPath(video: string, kind: SidecarKind, exists: (path: string) => boolean = existsSync): string {
  const own = sidecarPath(video, kind);
  if (exists(own)) return own;
  const legacy = legacySidecarPath(video, kind);
  return legacy !== own && exists(legacy) ? legacy : own;
}

/** Several sidecars of `video` read together, as a pair or set: their own
 * names if any of them exists, else the stem-keyed ones if any of those
 * does, else their own. Kept together so an event log and its raw log are
 * never read from different recordings (#394, #482). */
export function existingSidecarGroup<K extends SidecarKind>(video: string, kinds: readonly K[], exists: (path: string) => boolean = existsSync): Record<K, string> {
  const pick = (name: (kind: K) => string) => Object.fromEntries(kinds.map((k) => [k, name(k)])) as Record<K, string>;
  const own = pick((k) => sidecarPath(video, k));
  if (kinds.some((k) => exists(own[k]))) return own;
  const legacy = pick((k) => legacySidecarPath(video, k));
  return kinds.some((k) => legacy[k] !== own[k] && exists(legacy[k])) ? legacy : own;
}

/** True when `a` and `b` (e.g. demo.mp4 and demo.mkv in one folder) map to
 * the same stem-keyed sidecars, compared the way Windows compares paths. */
export function sharesSidecars(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = stripExt(resolve(p));
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}
