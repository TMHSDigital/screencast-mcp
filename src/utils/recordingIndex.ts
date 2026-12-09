/**
 * Searchable text timeline for a recording (#245).
 *
 * index_recording cuts a video into segments at its scene changes (plus evenly
 * spread fill points so no stretch goes unread for long), OCRs one keyframe per
 * segment, and attaches the input events, markers, and transcript cues that
 * fall inside each one. The result is a JSON sidecar, `<video>.index.json`,
 * that search_recording scores in process: agents find "when did the error
 * appear" as text with timecodes instead of pulling frames as images.
 *
 * Screen text is stored with secret-pattern matches (bug_report's pattern,
 * the one find_text's secret scans use) already replaced by [REDACTED], so the
 * sidecar never holds an on-screen token or password in plain text (#266). The
 * tradeoff: a regex search for a secret's shape no longer finds it in screen
 * text. Search results are masked again on the way out (transcript, events,
 * and markers are stored as they are). Everything here is pure except
 * fingerprintFile, readIndex, findIndex, and writeIndex. The segment/attach helpers are generic
 * enough to reuse for any other timeline built from the same sources.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ScreencastError } from "./errors.js";
import { renameWithRetry } from "./fileLock.js";
import { pickSceneFrames, type SceneChange } from "./media.js";
import { normalizeForMatch, regexRanges, MAX_QUERY_LENGTH } from "./ocr.js";
import { maskSecrets, DEFAULT_SECRET_PATTERN } from "./secrets.js";
import type { InputEvent } from "./events.js";
import { roleWords } from "./steps.js";
import type { Marker } from "./chapters.js";
import type { Cue } from "./captions.js";
import { assertOutputAllowed } from "./paths.js";
import { legacySidecarPath, MEDIA_EXT, sidecarPath } from "./sidecars.js";

export const INDEX_VERSION = 1;
/** Scene threshold for indexing: lower than sample_frames' default, since a
 * small dialog appearing is exactly the change worth a keyframe. */
export const DEFAULT_INDEX_THRESHOLD = 0.03;
export const DEFAULT_INDEX_FRAMES = 120;
export const MAX_INDEX_FRAMES = 600;
/** No stretch of video longer than this goes without a keyframe, while the
 * frame cap allows. */
export const MAX_SEGMENT_SEC = 10;
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
/** Longest snippet returned per match. */
export const MAX_SNIPPET = 200;
/** Matches listed per hit. */
export const MAX_MATCHES_PER_HIT = 5;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export interface TimedText {
  /** Video seconds. */
  t: number;
  text: string;
}

export interface IndexSegment {
  start: number;
  end: number;
  /** OCR lines of the segment's keyframe. */
  ocr: string[];
  events?: TimedText[];
  markers?: TimedText[];
  transcript?: TimedText[];
  /** App log lines (#334), secret-masked. */
  logs?: TimedText[];
}

export interface Fingerprint {
  size: number;
  mtimeMs: number;
  /** sha1 of the first and last 64 KB: cheap, and catches a rewrite in place. */
  sample: string;
}

export interface RecordingIndex {
  version: number;
  video: string;
  fingerprint: Fingerprint;
  durationSec: number;
  createdAt: string;
  sceneThreshold: number;
  maxFrames: number;
  /** Keyframes OCR'd (0 when OCR was unavailable). */
  framesRead: number;
  ocr: boolean;
  /** The OCR language asked for (#379); absent: the user-profile languages. */
  ocrLanguage?: string;
  segments: IndexSegment[];
}

export type HitSource = "screen" | "event" | "marker" | "transcript" | "log";

export interface SearchMatch {
  source: HitSource;
  t: number;
  text: string;
}

export interface SearchHit {
  start: number;
  end: number;
  /** Time of the first match (a cue, marker, or event can be more precise
   * than the segment start). */
  t: number;
  score: number;
  matches: SearchMatch[];
}

/** `<video file name>.index.json` (demo.mp4.index.json), next to the
 * recording: keyed on the full name, so demo.mp4 and demo.mkv in one folder
 * get an index each (#255). */
export function indexSidecarPath(video: string): string {
  return sidecarPath(video, "index.json");
}

/** The name sidecars had before #255 (`demo.index.json`), shared by every
 * recording with the same base name. Read only when its `video` field matches. */
export function legacyIndexSidecarPath(video: string): string {
  return legacySidecarPath(video, "index.json");
}

/** Same file path, the way Windows compares them (case-insensitive). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/** Whether an index was built from this recording: its path matches, or (a
 * recording moved along with its sidecar) its content fingerprint does. Pure. */
export function indexMatchesVideo(
  index: Pick<RecordingIndex, "video" | "fingerprint">,
  video: string,
  fingerprint?: Fingerprint,
): boolean {
  if (typeof index.video === "string" && samePath(index.video, video)) return true;
  return fingerprint !== undefined && !!index.fingerprint && sameFingerprint(index.fingerprint, fingerprint);
}

/** Where the index goes when the recording's folder is outside the allowed
 * output dirs: SCREENCAST_HOME/edits/indexes, keyed by the full path. */
export function fallbackIndexPath(video: string, editsDir: string): string {
  const key = createHash("sha1").update(resolve(video).toLowerCase()).digest("hex").slice(0, 12);
  const name = basename(video).replace(/\.[^.]+$/, "");
  return join(editsDir, "indexes", `${name}-${key}.index.json`);
}

/** The sidecar when it may be written there, else the fallback. */
export function indexWritePath(video: string, editsDir: string): string {
  const sidecar = indexSidecarPath(video);
  try {
    assertOutputAllowed(sidecar);
    return sidecar;
  } catch {
    return fallbackIndexPath(video, editsDir);
  }
}

/** The existing index for a video: the sidecar, the fallback under
 * edits/indexes, or a legacy `demo.index.json` that was built from this very
 * recording (#255). Null when there is none. */
export function findIndex(video: string, editsDir: string, fingerprint?: Fingerprint): string | null {
  for (const p of [indexSidecarPath(video), fallbackIndexPath(video, editsDir)]) if (existsSync(p)) return p;
  const legacy = legacyIndexSidecarPath(video);
  if (legacy !== indexSidecarPath(video) && existsSync(legacy)) {
    const index = readIndex(legacy);
    if (index && indexMatchesVideo(index, video, fingerprint)) return legacy;
  }
  return null;
}

export interface IndexWanted {
  fingerprint: Fingerprint;
  sceneThreshold: number;
  maxFrames: number;
  /** Whether Windows OCR works now. */
  ocrAvailable: boolean;
  /** The OCR language this run would use (#379). */
  ocrLanguage?: string;
}

/** Whether index_recording may reuse `prior`'s OCR'd segments: the same
 * recording content, the same settings, and not built without OCR when OCR
 * now works (an index without screen text would otherwise stay that way
 * after the user installs an OCR language, #255). Pure. */
export function canReuseIndex(prior: RecordingIndex | null, want: IndexWanted): prior is RecordingIndex {
  return (
    prior !== null &&
    sameFingerprint(prior.fingerprint, want.fingerprint) &&
    prior.sceneThreshold === want.sceneThreshold &&
    prior.maxFrames === want.maxFrames &&
    (prior.ocr || !want.ocrAvailable) &&
    (!prior.ocr || (prior.ocrLanguage ?? null) === (want.ocrLanguage ?? null))
  );
}

/** Screen text with secret-pattern matches replaced by [REDACTED], for
 * writing to the sidecar (#266). Masking twice changes nothing. Pure. */
export function maskSegmentText(segments: IndexSegment[], pattern: string = DEFAULT_SECRET_PATTERN): IndexSegment[] {
  return segments.map((s) => (s.ocr.length > 0 ? { ...s, ocr: maskSecrets(s.ocr, pattern) } : s));
}

const stemOf = (name: string) => name.replace(/\.[^.]+$/, "").toLowerCase();

/** The transcript index_recording picks up by default: `demo.mp4.srt`, else
 * `demo.srt` unless another video in the folder shares the base name (then it
 * could be either one's, #255). `siblings` are the folder's file names. Pure. */
export function defaultTranscriptPath(video: string, siblings: readonly string[]): { path: string | null; ambiguous: boolean } {
  const names = new Set(siblings.map((n) => n.toLowerCase()));
  const own = basename(video);
  if (names.has(`${own}.srt`.toLowerCase())) return { path: `${video}.srt`, ambiguous: false };
  const shortName = `${own.replace(/\.[^.]+$/, "")}.srt`;
  if (!names.has(shortName.toLowerCase())) return { path: null, ambiguous: false };
  const rival = siblings.some((n) => n.toLowerCase() !== own.toLowerCase() && MEDIA_EXT.test(n) && stemOf(n) === stemOf(own));
  return rival ? { path: null, ambiguous: true } : { path: join(dirname(video), shortName), ambiguous: false };
}

/**
 * Keyframe times: the opening frame and the strongest scene changes (within
 * maxFrames), then, while the cap allows, the longest gap (including the run
 * to the end) is halved until none is longer than maxGap. Sorted. Pure.
 */
export function planKeyframes(changes: SceneChange[], durationSec: number, maxFrames: number, maxGap = MAX_SEGMENT_SEC): number[] {
  const times = pickSceneFrames(
    changes.filter((c) => c.timeSec < durationSec),
    maxFrames,
  ).map(r3);
  while (times.length < maxFrames) {
    let best = -1;
    let gap = 0;
    for (let i = 0; i < times.length; i++) {
      const g = (times[i + 1] ?? durationSec) - times[i]!;
      if (g > gap) {
        gap = g;
        best = i;
      }
    }
    if (best === -1 || gap <= maxGap) break;
    times.splice(best + 1, 0, r3(times[best]! + gap / 2));
  }
  return [...new Set(times)].sort((a, b) => a - b);
}

/** Segments from keyframe starts, each running to the next (the last to the
 * end). Pure. */
export function segmentsFrom(starts: number[], durationSec: number): Array<{ start: number; end: number }> {
  return starts.map((start, i) => ({ start, end: r3(starts[i + 1] ?? durationSec) }));
}

/** Where to grab a segment's keyframe: just inside it (a seek exactly onto a
 * change can land on the frame before), never past its end. Pure. */
export function keyframeTime(seg: { start: number; end: number }): number {
  return r3(seg.start + Math.min(0.25, (seg.end - seg.start) / 2));
}

/** Join neighbouring segments that read the same text: a static stretch cut
 * by fill points or a cursor blink becomes one segment. Pure. */
export function mergeSegments(segments: IndexSegment[]): IndexSegment[] {
  const out: IndexSegment[] = [];
  for (const seg of segments) {
    const prev = out.at(-1);
    if (prev && prev.ocr.join("\n") === seg.ocr.join("\n") && !seg.events && !seg.markers && !seg.transcript) {
      prev.end = seg.end;
    } else {
      out.push({ ...seg, ocr: [...seg.ocr] });
    }
  }
  return out;
}

/** Input events as searchable text: clicks, shortcuts, typing bursts, scrolls,
 * and log gaps. Moves and button-ups are noise for search. Pure. */
export function eventTexts(events: InputEvent[]): TimedText[] {
  const out: TimedText[] = [];
  for (const e of events) {
    const at = `at ${Math.round(e.x)},${Math.round(e.y)}`;
    let text: string | null = null;
    if (e.type === "down") {
      const el = e.element;
      text = `click ${e.button ?? "left"} ${at}` + (el ? ` ${roleWords(el.role)}${el.name ? ` ${el.name}` : ""}${el.app ? ` ${el.app}` : ""}` : "");
    }
    else if (e.type === "key") text = `shortcut ${e.keys ?? "key"}`;
    else if (e.type === "typing") text = `typing ${r3(e.durationSec ?? 0)} s`;
    else if (e.type === "wheel") text = `scroll ${(e.delta ?? 0) > 0 ? "up" : "down"} ${at}`;
    else if (e.type === "gap") text = `event gap (${e.reason ?? "unknown"})`;
    else if (e.type === "focus") text = `switch to ${e.app ?? "app"}${e.title ? ` ${e.title}` : ""}`;
    if (text) out.push({ t: r3(e.t), text });
  }
  return out;
}

export function markerTexts(markers: readonly Marker[]): TimedText[] {
  return markers.map((m) => ({ t: r3(m.t), text: m.label }));
}

export function cueTexts(cues: readonly Cue[]): TimedText[] {
  return cues.map((c) => ({ t: r3(c.start), text: c.text.replace(/\s+/g, " ").trim() })).filter((c) => c.text);
}

/** Put each item in the segment that holds its time (the last segment also
 * takes anything at or past its end). Returns new segments. Pure. */
export function attach(segments: IndexSegment[], items: TimedText[], field: "events" | "markers" | "transcript" | "logs"): IndexSegment[] {
  const out = segments.map((s) => {
    const { [field]: _old, ...rest } = s;
    return rest as IndexSegment;
  });
  if (out.length === 0) return out;
  // Segments are in time order and do not overlap: binary-search the last one
  // starting at or before t, instead of scanning them all per item (#358).
  const holding = (t: number): number => {
    let lo = 0;
    let hi = out.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (out[mid]!.start <= t) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found !== -1 && t < out[found]!.end ? found : -1;
  };
  for (const item of [...items].sort((a, b) => a.t - b.t)) {
    let i = holding(item.t);
    if (i === -1) i = item.t < out[0]!.start ? 0 : out.length - 1;
    const seg = out[i]!;
    (seg[field] ??= []).push(item);
  }
  return out;
}

/** Fingerprint a file without reading all of it. */
export function fingerprintFile(path: string): Fingerprint {
  const st = statSync(path);
  const hash = createHash("sha1");
  const chunk = 64 * 1024;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(chunk);
    for (const pos of st.size > chunk ? [0, st.size - chunk] : [0]) {
      const n = readSync(fd, buf, 0, chunk, pos);
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return { size: st.size, mtimeMs: Math.round(st.mtimeMs), sample: hash.digest("hex") };
}

export function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.sample === b.sample;
}

/** Parse an index file's text; null when it is not a current index. Pure. */
export function parseIndex(text: string): RecordingIndex | null {
  try {
    const data = JSON.parse(text) as RecordingIndex;
    if (data?.version !== INDEX_VERSION || !Array.isArray(data.segments) || !data.fingerprint) return null;
    // An index is read back from a sidecar anyone may have written (#502):
    // a segment without its time span makes the file not an index, and a
    // list of the wrong shape inside one is emptied, so a search skips it
    // instead of failing on it later.
    const segments: IndexSegment[] = [];
    for (const raw of data.segments as unknown[]) {
      const s = raw as Partial<IndexSegment> | null;
      if (!s || typeof s !== "object" || !Number.isFinite(s.start) || !Number.isFinite(s.end)) return null;
      const timed = (list: unknown): TimedText[] | undefined =>
        Array.isArray(list)
          ? list.filter((it): it is TimedText => !!it && typeof it === "object" && Number.isFinite((it as TimedText).t) && typeof (it as TimedText).text === "string")
          : undefined;
      const seg: IndexSegment = { ...(s as IndexSegment), ocr: Array.isArray(s.ocr) ? s.ocr.filter((line) => typeof line === "string") : [] };
      for (const key of ["events", "markers", "transcript", "logs"] as const) {
        const list = timed(s[key]);
        if (list) seg[key] = list;
        else delete seg[key];
      }
      segments.push(seg);
    }
    return { ...data, segments };
  } catch {
    return null;
  }
}

export function readIndex(path: string): RecordingIndex | null {
  try {
    return parseIndex(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Parsed indexes for search, keyed by path and checked by size and mtime, so
 * repeated (library) searches do not re-read and re-parse every file (#346).
 * Least recently used first, and bounded by the files' total size rather than
 * a count (#392): a library scan of many small indexes stays cached, while a
 * few huge ones cannot hold hundreds of MB. Callers must not mutate what it
 * returns. */
const indexCache = new Map<string, { size: number; mtimeMs: number; index: RecordingIndex }>();
export const INDEX_CACHE_MAX_BYTES = 64 * 1024 * 1024;
let indexCacheBytes = 0;
let indexCacheMax = INDEX_CACHE_MAX_BYTES;

/** For tests: a smaller budget, so a scan larger than the cache is cheap to
 * build. Returns the previous budget. */
export function setIndexCacheBudgetForTests(bytes: number): number {
  const prev = indexCacheMax;
  indexCacheMax = bytes;
  return prev;
}

function dropCached(path: string): void {
  const old = indexCache.get(path);
  if (!old) return;
  indexCacheBytes -= old.size;
  indexCache.delete(path);
}

/**
 * `evict: false` (a library scan, #497): use what is cached, and cache a new
 * index only if it fits without evicting anything. A scan that reads every
 * index in the same order would otherwise push out, least recently used
 * first, exactly the ones it reads first next time, so nothing beyond the
 * budget would ever be a hit.
 */
export function readIndexCached(path: string, opts: { evict?: boolean } = {}): RecordingIndex | null {
  let st: { size: number; mtimeMs: number };
  try {
    st = statSync(path);
  } catch {
    dropCached(path);
    return null;
  }
  const hit = indexCache.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    // Move it to the back: the front is evicted first.
    indexCache.delete(path);
    indexCache.set(path, hit);
    return hit.index;
  }
  dropCached(path);
  const index = readIndex(path);
  if (!index) return null;
  if (st.size > indexCacheMax) return index;
  if (opts.evict === false && indexCacheBytes + st.size > indexCacheMax) return index;
  while (indexCacheBytes + st.size > indexCacheMax && indexCache.size > 0) dropCached(indexCache.keys().next().value!);
  indexCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, index });
  indexCacheBytes += st.size;
  return index;
}

/** Write atomically (temp + rename). */
export function writeIndex(path: string, index: RecordingIndex): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(index));
  renameWithRetry(tmp, path);
}

function snippet(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > MAX_SNIPPET ? `${s.slice(0, MAX_SNIPPET - 1)}…` : s;
}

interface Item extends SearchMatch {
  seg: number;
}

function itemsOf(index: RecordingIndex): Item[] {
  const items: Item[] = [];
  index.segments.forEach((s, seg) => {
    for (const text of s.ocr) items.push({ seg, source: "screen", t: s.start, text });
    for (const [source, list] of [["event", s.events], ["marker", s.markers], ["transcript", s.transcript], ["log", s.logs]] as const) {
      for (const it of list ?? []) items.push({ seg, source, t: it.t, text: it.text });
    }
  });
  return items;
}

/**
 * Search the index. A plain query matches through OCR misreads
 * (normalizeForMatch); a segment whose items hold the whole phrase scores 2 per
 * matching item, and one that only holds every word of it (spread over lines)
 * scores 1. A regex query scores 2 per matching item. Matching runs on the
 * text with secret-pattern matches masked (unless secretPattern is null), so
 * neither snippets nor hits reveal a secret. Hits come back best first, then
 * earliest. Pure.
 */
/** Reject a query search cannot use. Pure. */
export function checkQuery(query: string, regex: boolean): void {
  if (query.trim().length === 0) throw new ScreencastError("query must not be empty.");
  if (query.length > MAX_QUERY_LENGTH) {
    throw new ScreencastError(`The query is ${query.length} characters; at most ${MAX_QUERY_LENGTH} are allowed.`);
  }
  // normalizeForMatch folds "-", "_" and spaces into "_", which is in nearly
  // every item: a query of only punctuation would match everything (#255).
  if (!regex && !/[\p{L}\p{N}]/u.test(normalizeForMatch(query))) {
    throw new ScreencastError("query needs at least one letter or digit.", "For punctuation, use regex: true.");
  }
  if (regex) regexRanges([""], query);
}

/** An index's items with secrets masked, and their normalized text, per
 * masking pattern ("" = none). Cached on the index object: masking every item
 * is most of a search's cost, and a cached (readIndexCached) index is searched
 * again and again (#346). */
const maskedCache = new WeakMap<RecordingIndex, Map<string, { items: Item[]; norm: string[] }>>();

function maskedItems(index: RecordingIndex, pattern: string): { items: Item[]; norm: string[] } {
  let byPattern = maskedCache.get(index);
  if (!byPattern) maskedCache.set(index, (byPattern = new Map()));
  const hit = byPattern.get(pattern);
  if (hit) return hit;
  const raw = itemsOf(index);
  const masked = pattern ? maskSecrets(raw.map((i) => i.text), pattern) : raw.map((i) => i.text);
  const items = raw.map((item, i) => ({ ...item, text: masked[i] ?? "" }));
  const entry = { items, norm: items.map((i) => normalizeForMatch(i.text)) };
  byPattern.set(pattern, entry);
  return entry;
}

export function searchIndex(
  index: RecordingIndex,
  query: string,
  opts: { regex?: boolean; limit?: number; secretPattern?: string | null; video?: string; fingerprint?: Fingerprint } = {},
): { hits: SearchHit[]; total: number } {
  checkQuery(query, opts.regex === true);
  if (opts.video !== undefined && !indexMatchesVideo(index, opts.video, opts.fingerprint)) {
    throw new ScreencastError(`The index found is for ${index.video}, not ${opts.video}.`, "Run index_recording on this recording.");
  }
  // Match against masked text, so a regex shaped like a secret cannot confirm
  // one through hit counts and timecodes even in a sidecar written before
  // screen text was masked on disk (#266).
  const pattern = opts.secretPattern === undefined ? DEFAULT_SECRET_PATTERN : opts.secretPattern;
  const { items, norm } = maskedItems(index, pattern ?? "");
  const matched = new Map<number, { score: number; matches: Item[] }>();
  const add = (item: Item, score: number) => {
    const entry = matched.get(item.seg) ?? { score: 0, matches: [] };
    entry.score += score;
    entry.matches.push(item);
    matched.set(item.seg, entry);
  };
  if (opts.regex) {
    const ranges = regexRanges(items.map((i) => i.text), query);
    items.forEach((item, i) => {
      if ((ranges[i] ?? []).length > 0) add(item, 2);
    });
  } else {
    const needle = normalizeForMatch(query.trim());
    const words = needle.split("_").filter(Boolean);
    items.forEach((item, i) => {
      if (norm[i]!.includes(needle)) add(item, 2);
    });
    if (words.length > 1) {
      const bySeg = new Map<number, number[]>();
      items.forEach((item, i) => {
        const list = bySeg.get(item.seg);
        if (list) list.push(i);
        else bySeg.set(item.seg, [i]);
      });
      for (const [seg, idx] of bySeg) {
        if (matched.has(seg)) continue;
        if (!words.every((w) => idx.some((i) => norm[i]!.includes(w)))) continue;
        for (const i of idx) if (words.some((w) => norm[i]!.includes(w))) add(items[i]!, 0);
        matched.get(seg)!.score = 1;
      }
    }
  }
  const ranked = [...matched.entries()]
    .map(([seg, m]) => ({ seg, ...m }))
    .sort((a, b) => b.score - a.score || index.segments[a.seg]!.start - index.segments[b.seg]!.start);
  const chosen = ranked.slice(0, opts.limit ?? DEFAULT_SEARCH_LIMIT);
  const hits = chosen.map((c) => {
    const seg = index.segments[c.seg]!;
    const matches = c.matches.slice(0, MAX_MATCHES_PER_HIT).map((m) => ({ source: m.source, t: m.t, text: snippet(m.text) }));
    return { start: seg.start, end: seg.end, t: Math.min(...c.matches.map((m) => m.t)), score: c.score, matches };
  });
  return { hits, total: matched.size };
}

/** At most this many recordings in a library search's grouped results. */
export const MAX_LIBRARY_RECORDINGS = 20;

/** Where index files live under SCREENCAST_HOME: sidecars next to recordings
 * and edits, and the fallback folder (the same places retention prunes). */
export function libraryIndexDirs(root: string): string[] {
  return [join(root, "recordings"), join(root, "edits"), join(root, "edits", "indexes")];
}

/** Every `*.index.json` in the library folders. */
export function listLibraryIndexes(root: string): string[] {
  const out: string[] = [];
  for (const dir of libraryIndexDirs(root)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) if (n.endsWith(".index.json")) out.push(join(dir, n));
  }
  return out;
}

export interface LibraryEntry {
  indexPath: string;
  index: RecordingIndex;
}

export interface LibraryHit extends SearchHit {
  video: string;
}

export interface LibraryRecording {
  video: string;
  indexPath: string;
  /** Matching segments in this recording. */
  total: number;
  /** Score of its best hit. */
  best: number;
}

/**
 * Search many indexes at once (#325): one entry per recording (the newest
 * index when a video has several, e.g. a legacy sidecar and a fallback),
 * recordings ranked by their best hit, and the best `limit` hits overall,
 * each naming its video. Pure.
 */
export function searchLibrary(
  entries: LibraryEntry[],
  query: string,
  opts: { regex?: boolean; limit?: number } = {},
): { hits: LibraryHit[]; total: number; recordings: LibraryRecording[]; searched: number } {
  checkQuery(query, opts.regex === true);
  const newest = new Map<string, LibraryEntry>();
  for (const e of entries) {
    const key = resolve(e.index.video).toLowerCase();
    const prior = newest.get(key);
    if (!prior || e.index.createdAt > prior.index.createdAt) newest.set(key, e);
  }
  const limit = opts.limit ?? DEFAULT_SEARCH_LIMIT;
  const recordings: LibraryRecording[] = [];
  const hits: LibraryHit[] = [];
  let total = 0;
  for (const e of newest.values()) {
    const res = searchIndex(e.index, query, { regex: opts.regex, limit });
    if (res.total === 0) continue;
    total += res.total;
    recordings.push({ video: e.index.video, indexPath: e.indexPath, total: res.total, best: res.hits[0]!.score });
    for (const h of res.hits) hits.push({ video: e.index.video, ...h });
  }
  recordings.sort((a, b) => b.best - a.best || b.total - a.total);
  hits.sort((a, b) => b.score - a.score);
  return { hits: hits.slice(0, limit), total, recordings: recordings.slice(0, MAX_LIBRARY_RECORDINGS), searched: newest.size };
}
