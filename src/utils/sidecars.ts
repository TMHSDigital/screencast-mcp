/**
 * Stem-keyed sidecar names (#394): `demo.mp4` -> `demo.events.jsonl`,
 * `demo.markers.json`, `demo.perf.jsonl`, `demo.logs.jsonl`, `demo.srt`.
 * One place builds them, and says when two files would share them. Pure.
 */
import { resolve } from "node:path";

/** A sidecar name ending, appended to the video's path without its extension. */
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

/** `path` without its extension (the last `.xxx` of the file name). */
export function stripExt(path: string): string {
  return path.replace(/\.[^./\\]+$/, "");
}

/** The `kind` sidecar of `video`: `<video without extension>.<kind>`. */
export function sidecarPath(video: string, kind: SidecarKind): string {
  return `${stripExt(video)}.${kind}`;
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
