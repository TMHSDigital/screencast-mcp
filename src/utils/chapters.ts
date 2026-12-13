/**
 * Markers and chapters (#174).
 *
 * add_marker stamps a labelled moment on a recording's video clock. Markers
 * live in the session record and in a `<video>.markers.json` sidecar next to
 * the file, so a tool given only the path (chapters, pipeline, the review
 * player) finds them too. The chapters tool turns markers, scene changes, or
 * transcript sections into chapters: an FFMETADATA file muxed into the
 * mp4/mkv/mov with stream copy (no re-encode), plus YouTube chapter text.
 * pipeline re-times markers through its trims and speed changes.
 *
 * Everything here is pure except the sidecar read/write and probeChapters.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ScreencastError } from "./errors.js";
import { renameWithRetry } from "./fileLock.js";
import { requireFfmpeg, runCapture } from "./ffmpeg.js";
import type { SceneChange } from "./sampling.js";
import type { Cue } from "./captions.js";
import { cutShift } from "./timeline.js";
import { existingSidecarPath } from "./sidecars.js";
import { r3 } from "./num.js";
import { sliceText } from "./text.js";

export interface Marker {
  /** Video seconds. */
  t: number;
  label: string;
  /** Wall-clock time it was added (ISO), when stamped live. */
  at?: string;
}

export interface ChapterPoint {
  start: number;
  title: string;
}

export interface Chapter {
  start: number;
  end: number;
  title: string;
}

/** A timing change a pipeline step makes: a trim keeps [start, end) and
 * shifts it to 0; a speed change divides every time by the factor; a cut
 * removes sorted spans (cut_idle, #244). See timeline.ts. */
export type TimeOp =
  | { op: "trim"; start: number; end: number }
  | { op: "speed"; factor: number }
  /** Spans removed, or with `factor`, played faster (#320). */
  | { op: "cut"; spans: Array<{ start: number; end: number; factor?: number; ease?: number }> }
  /** Everything from `at` (default 0) moved later by `sec`: an intro title
   * card put in front (#367), or a freeze frame inserted at `at` (#420). */
  | { op: "shift"; sec: number; at?: number };

export const MAX_MARKERS = 500;
export const MAX_LABEL = 200;
/** YouTube's rules for chapters in a description: the first at 0:00, at least
 * three, each at least ten seconds long. */
const YOUTUBE_MIN_CHAPTERS = 3;
export const YOUTUBE_MIN_CHAPTER_SEC = 10;

/** The sidecar holding a video's markers: `demo.mp4.markers.json`, or the
 * earlier `demo.markers.json` when only that exists (#394). */
export function markersPath(video: string): string {
  return existingSidecarPath(video, "markers.json");
}

/** A live marker's video time: seconds since the first captured frame. */
export function markerTimeSec(videoStartMs: number, nowMs: number): number {
  return Math.max(0, r3((nowMs - videoStartMs) / 1000));
}

/** One line, collapsed whitespace, bounded length. */
export function cleanLabel(label: string, max = MAX_LABEL): string {
  const s = label.replace(/\s+/g, " ").trim();
  return s.length > max ? `${sliceText(s, max - 1).trimEnd()}…` : s;
}

/** Add a marker in time order (after any at the same time). Pure. */
export function insertMarker(list: readonly Marker[], marker: Marker): Marker[] {
  if (list.length >= MAX_MARKERS) {
    throw new ScreencastError(`A recording holds at most ${MAX_MARKERS} markers.`);
  }
  const label = cleanLabel(marker.label);
  if (!label) throw new ScreencastError("A marker needs a non-empty label.");
  if (!Number.isFinite(marker.t) || marker.t < 0) throw new ScreencastError("A marker time must be a non-negative number of seconds.");
  const m: Marker = { ...marker, t: r3(marker.t), label };
  const i = list.findIndex((x) => x.t > m.t);
  return i === -1 ? [...list, m] : [...list.slice(0, i), m, ...list.slice(i)];
}

/** A change to one existing marker (#466), picked by its 1-based place in
 * time order, as a list shows it: labels can repeat, places cannot. */
export type MarkerEdit =
  | { action: "rename"; index: number; label: string }
  | { action: "move"; index: number; t: number }
  | { action: "remove"; index: number };

/** Apply one MarkerEdit; returns the new list in time order. Pure. */
export function editMarker(list: readonly Marker[], edit: MarkerEdit): Marker[] {
  const sorted = [...list].sort((a, b) => a.t - b.t);
  const i = edit.index - 1;
  const old = sorted[i];
  if (!Number.isInteger(edit.index) || !old) {
    throw new ScreencastError(
      sorted.length === 0 ? "There are no markers to change." : `No marker ${edit.index}: pick 1 to ${sorted.length} (action list shows them).`,
    );
  }
  const rest = [...sorted.slice(0, i), ...sorted.slice(i + 1)];
  if (edit.action === "remove") return rest;
  if (edit.action === "rename") {
    const label = cleanLabel(edit.label);
    if (!label) throw new ScreencastError("A marker needs a non-empty label.");
    return [...sorted.slice(0, i), { ...old, label }, ...sorted.slice(i + 1)];
  }
  return insertMarker(rest, { ...old, t: edit.t });
}

function isMarker(v: unknown): v is Marker {
  const m = v as Marker;
  return !!m && typeof m.t === "number" && Number.isFinite(m.t) && m.t >= 0 && typeof m.label === "string";
}

/** Parse a sidecar's text; entries that are not markers are skipped. Pure. */
export function parseMarkerSidecar(text: string): Marker[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : (data as { markers?: unknown })?.markers;
  return Array.isArray(list) ? list.filter(isMarker).sort((a, b) => a.t - b.t) : [];
}

/** A video's markers from its sidecar, or [] when there is none. */
export function readMarkers(video: string): Marker[] {
  const path = markersPath(video);
  if (!existsSync(path)) return [];
  try {
    return parseMarkerSidecar(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** Write a video's markers sidecar atomically (temp + rename). `path` is for
 * a new file whose sidecar must not be an earlier stem-keyed one in its
 * folder (a pipeline output next to its same-stem input, #394). */
export function writeMarkers(video: string, markers: readonly Marker[], sessionId?: string, path: string = markersPath(video)): string {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...(sessionId ? { sessionId } : {}), markers }, null, 2));
  renameWithRetry(tmp, path);
  return path;
}

/**
 * Re-time markers through trims, speed changes and cuts, in order. A trim drops the
 * markers outside what it keeps, except that the last marker before the kept
 * range moves to its start (unless one is already there): the chapter it opens
 * is still running when the kept range begins. Pure.
 */
export function retimeMarkers(markers: readonly Marker[], ops: readonly TimeOp[]): Marker[] {
  let cur = [...markers].sort((a, b) => a.t - b.t);
  for (const op of ops) {
    if (op.op === "speed") {
      cur = cur.map((m) => ({ ...m, t: r3(m.t / op.factor) }));
      continue;
    }
    if (op.op === "cut") {
      // A marker inside a removed span lands where the span was.
      cur = cur.map((m) => ({ ...m, t: r3(m.t - cutShift(m.t, op.spans)) }));
      continue;
    }
    if (op.op === "shift") {
      cur = cur.map((m) => (m.t >= (op.at ?? 0) ? { ...m, t: r3(m.t + op.sec) } : m));
      continue;
    }
    const inside = cur.filter((m) => m.t >= op.start && m.t < op.end).map((m) => ({ ...m, t: r3(m.t - op.start) }));
    const carried = cur.filter((m) => m.t < op.start).at(-1);
    cur = carried && !inside.some((m) => m.t < 0.001) ? [{ ...carried, t: 0 }, ...inside] : inside;
  }
  return cur;
}

/**
 * Turn points into chapters that cover [0, duration): sorted, clamped, and
 * spaced at least `minChapterSec` apart (a later point too close to the one
 * before is dropped). A first point within `minChapterSec` of 0 moves to 0;
 * otherwise an `introTitle` chapter opens the video. A last chapter shorter
 * than `minChapterSec` merges into the one before. Pure.
 */
export function buildChapters(
  points: readonly ChapterPoint[],
  durationSec: number,
  opts: { minChapterSec?: number; introTitle?: string } = {},
): Chapter[] {
  const min = Math.max(0.001, opts.minChapterSec ?? 1);
  const sorted = points
    .filter((p) => Number.isFinite(p.start) && p.start >= 0 && p.start < durationSec)
    .map((p, i) => ({ start: r3(p.start), title: cleanLabel(p.title, 100) || `Chapter ${i + 1}` }))
    .sort((a, b) => a.start - b.start);
  const kept: ChapterPoint[] = [];
  for (const p of sorted) {
    const last = kept.at(-1);
    if (!last) {
      if (p.start < min) kept.push({ ...p, start: 0 });
      else kept.push({ start: 0, title: opts.introTitle ?? "Intro" }, p);
    } else if (p.start - last.start >= min) {
      kept.push(p);
    }
  }
  const lastKept = kept.at(-1);
  if (kept.length > 1 && lastKept && durationSec - lastKept.start < min) kept.pop();
  return kept.map((p, i) => ({ start: p.start, end: r3(kept[i + 1]?.start ?? durationSec), title: p.title }));
}

/** `M:SS`, or `H:MM:SS` for a video an hour or longer (seconds floored). */
export function youtubeTimestamp(sec: number, long: boolean): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return long ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${Math.floor(s / 60)}:${ss}`;
}

/** YouTube chapter text for a description, and the rules it breaks. Pure. */
export function youtubeChapters(chapters: readonly Chapter[], durationSec: number): { text: string; issues: string[] } {
  const long = durationSec >= 3600;
  const text = chapters.map((c) => `${youtubeTimestamp(c.start, long)} ${c.title}`).join("\n");
  const issues: string[] = [];
  if (chapters.length < YOUTUBE_MIN_CHAPTERS) {
    issues.push(`YouTube needs at least ${YOUTUBE_MIN_CHAPTERS} chapters; there are ${chapters.length}.`);
  }
  if (chapters[0] && chapters[0].start !== 0) issues.push("YouTube needs the first chapter at 0:00.");
  const short = chapters.filter((c) => c.end - c.start < YOUTUBE_MIN_CHAPTER_SEC);
  if (short.length > 0) {
    issues.push(
      `YouTube needs every chapter to be at least ${YOUTUBE_MIN_CHAPTER_SEC} s long; ${short.length} ` +
        `${short.length === 1 ? "is" : "are"} shorter (${short.map((c) => `"${c.title}"`).join(", ")}). ` +
        `Raise minChapterSec to ${YOUTUBE_MIN_CHAPTER_SEC} to merge them.`,
    );
  }
  return { text, issues };
}

/** Escape a value for an FFMETADATA file: `=`, `;`, `#`, `\`, and newlines. */
export function escapeFfmetadata(value: string): string {
  return value.replace(/[=;#\\\n]/g, (c) => `\\${c}`);
}

/** The FFMETADATA file ffmpeg reads with `-f ffmetadata`, times in ms. Pure. */
export function ffmetadata(chapters: readonly Chapter[]): string {
  const lines = [";FFMETADATA1"];
  for (const c of chapters) {
    lines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${Math.round(c.start * 1000)}`,
      `END=${Math.round(c.end * 1000)}`,
      `title=${escapeFfmetadata(c.title)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Markers as chapter points. */
export function markerPoints(markers: readonly Marker[]): ChapterPoint[] {
  return markers.map((m) => ({ start: m.t, title: m.label }));
}

/** Chapter points at the strongest scene changes, at least `minChapterSec`
 * from each other and from 0, at most `maxChapters` including the opening
 * one; titled Scene 1, Scene 2, ... in time order. Pure. */
export function scenePoints(scenes: readonly SceneChange[], minChapterSec: number, maxChapters: number): ChapterPoint[] {
  const picked: number[] = [0];
  for (const s of [...scenes].sort((a, b) => b.score - a.score)) {
    if (picked.length >= maxChapters) break;
    if (picked.every((t) => Math.abs(t - s.timeSec) >= minChapterSec)) picked.push(s.timeSec);
  }
  return picked.sort((a, b) => a - b).map((t, i) => ({ start: t, title: `Scene ${i + 1}` }));
}

/** First words of a cue, for a chapter title: one line, cut at a word. */
function cueTitle(text: string, max = 60): string {
  // [^<>]: a tag holds no "<", so each try stops at the next one and a long
  // run of unclosed "<" is linear, not quadratic.
  const s = text.replace(/<[^<>]+>/g, "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = sliceText(s, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Transcript sections: a new section starts at a cue that follows a pause of
 * at least `gapSec`, once the current section is `minChapterSec` long; each is
 * titled by its first words. Pure. */
export function transcriptPoints(cues: readonly Cue[], opts: { gapSec?: number; minChapterSec?: number } = {}): ChapterPoint[] {
  const gap = opts.gapSec ?? 2;
  const min = opts.minChapterSec ?? 30;
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const out: ChapterPoint[] = [];
  let prevEnd = -Infinity;
  for (const c of sorted) {
    const last = out.at(-1);
    if (!last || (c.start - prevEnd >= gap && c.start - last.start >= min)) {
      out.push({ start: c.start, title: cueTitle(c.text) });
    }
    prevEnd = Math.max(prevEnd, c.end);
  }
  return out;
}

export type ChapterContainer = ".mp4" | ".mkv" | ".mov";

/** A soft subtitle track to mux (#339). */
export interface SubtitleTrack {
  file: string;
  /** ISO 639-2, e.g. "eng". */
  language?: string;
  /** Shown in players' track menus, e.g. "English". */
  title?: string;
  /** Turned on by default. */
  default?: boolean;
}

/** At most this many soft subtitle tracks in one mux. */
export const MAX_SUBTITLE_TRACKS = 8;

/**
 * Mux chapters (and optionally soft subtitle tracks) into a copy of the
 * video with stream copy: input 1 is the FFMETADATA file, inputs 2+ the
 * subtitles, one track each (#339). Global metadata stays the source's;
 * chapters come only from the file. New subtitle tracks replace the source's
 * subtitle tracks; they are mov_text in mp4/mov and copied as is into mkv.
 * Pure.
 */
export function buildChaptersMuxArgs(
  input: string,
  metaFile: string,
  output: string,
  opts: { container: ChapterContainer; subtitles?: readonly SubtitleTrack[] },
): string[] {
  const subs = opts.subtitles ?? [];
  if (subs.length > MAX_SUBTITLE_TRACKS) throw new ScreencastError(`At most ${MAX_SUBTITLE_TRACKS} subtitle tracks.`);
  return [
    "-y",
    "-i", input,
    "-f", "ffmetadata", "-i", metaFile,
    ...subs.flatMap((s) => ["-i", s.file]),
    "-map", "0:v", "-map", "0:a?",
    ...(subs.length ? subs.flatMap((_, i) => ["-map", `${i + 2}:s:0`]) : ["-map", "0:s?"]),
    "-map_metadata", "0",
    "-map_chapters", "1",
    "-c", "copy",
    ...(subs.length ? ["-c:s", opts.container === ".mkv" ? "copy" : "mov_text"] : []),
    ...subs.flatMap((s, i) => [
      ...(s.language ? [`-metadata:s:s:${i}`, `language=${s.language}`] : []),
      ...(s.title ? [`-metadata:s:s:${i}`, `title=${s.title}`] : []),
      ...(subs.length > 1 || s.default !== undefined ? [`-disposition:s:${i}`, s.default ? "default" : "0"] : []),
    ]),
    ...(opts.container === ".mkv" ? [] : ["-movflags", "+faststart"]),
    output,
  ];
}

/** ffprobe arguments that print a file's chapters as JSON. */
function buildChaptersProbeArgs(input: string): string[] {
  return ["-v", "quiet", "-print_format", "json", "-show_chapters", input];
}

/** Parse ffprobe's -show_chapters JSON. Pure. */
export function parseChaptersProbe(stdout: string): Chapter[] {
  let data: { chapters?: Array<{ start_time?: string; end_time?: string; tags?: { title?: string } }> };
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  return (data.chapters ?? []).flatMap((c, i) => {
    const start = Number(c.start_time);
    const end = Number(c.end_time);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
    return [{ start: r3(start), end: r3(end), title: c.tags?.title ?? `Chapter ${i + 1}` }];
  });
}

/** The chapters embedded in a media file ([] when none, or on a probe error). */
export async function probeChapters(input: string, signal?: AbortSignal): Promise<Chapter[]> {
  const { ffprobe } = requireFfmpeg();
  const res = await runCapture(ffprobe, buildChaptersProbeArgs(input), 30_000, { signal });
  return res.code === 0 ? parseChaptersProbe(res.stdout) : [];
}

/** Markers for a video: its sidecar, else its embedded chapters. */
export async function markersOrChapters(video: string, signal?: AbortSignal): Promise<{ markers: Marker[]; from: "sidecar" | "chapters" | null }> {
  const sidecar = readMarkers(video);
  if (sidecar.length > 0) return { markers: sidecar, from: "sidecar" };
  const embedded = await probeChapters(video, signal);
  if (embedded.length > 0) return { markers: embedded.map((c) => ({ t: c.start, label: c.title })), from: "chapters" };
  return { markers: [], from: null };
}

/** The time of the marker labelled `label`, ignoring case and outer spaces
 * (#402). Throws, listing the labels there are, when none matches. Pure. */
export function markerTime(markers: readonly Marker[], label: string): number {
  const want = label.trim().toLowerCase();
  const m = markers.find((k) => k.label.trim().toLowerCase() === want);
  if (m) return m.t;
  if (markers.length === 0) {
    throw new ScreencastError(`No marker "${label}": this video has no markers or chapters.`, "Add one with add_marker, or press the marker hotkey while recording.");
  }
  throw new ScreencastError(`No marker "${label}". Markers: ${markers.map((k) => `"${k.label}"`).join(", ")}.`);
}

/** start/end from startMarker/endMarker, for trim and export_gif (#402).
 * A marker and a plain time for the same end are refused. Reads the markers
 * only when a marker is named. */
export async function markerSpan(
  video: string,
  opts: { start?: number; end?: number; duration?: number; startMarker?: string; endMarker?: string },
  signal?: AbortSignal,
): Promise<{ start?: number; end?: number }> {
  if (opts.startMarker !== undefined && opts.start !== undefined) throw new ScreencastError("Give start or startMarker, not both.");
  if (opts.endMarker !== undefined && (opts.end !== undefined || opts.duration !== undefined)) {
    throw new ScreencastError("Give end (or duration) or endMarker, not both.");
  }
  if (opts.startMarker === undefined && opts.endMarker === undefined) {
    return { ...(opts.start !== undefined ? { start: opts.start } : {}), ...(opts.end !== undefined ? { end: opts.end } : {}) };
  }
  const { markers } = await markersOrChapters(video, signal);
  const start = opts.startMarker !== undefined ? markerTime(markers, opts.startMarker) : opts.start;
  const end = opts.endMarker !== undefined ? markerTime(markers, opts.endMarker) : opts.end;
  if (start !== undefined && end !== undefined && !(end > start)) {
    throw new ScreencastError(`The end (${end}s) is not after the start (${start}s); check the marker order.`);
  }
  return { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
}
