/**
 * Instant replay (#197): a rolling recording buffer, and saving its last N
 * seconds after the fact.
 *
 * A replay session records with ffmpeg's segment muxer instead of one mp4:
 * `segmentSec`-long MPEG-TS segments in a ring of `wrap` files
 * (`-segment_wrap`), so disk use stays at about the buffer length however
 * long the session runs. Keyframes are forced on every segment boundary, so
 * each segment starts cleanly. ffmpeg rewrites a CSV list of the segments in
 * the ring (name, start, end) as each one completes.
 *
 * save_replay snapshots the segments it needs (plus the one still being
 * written), joins them with a stream copy, and cuts the join to the requested
 * length. The cut is a stream copy too, so it is near-instant: the frames
 * between the segment's keyframe and the cut stay in the file behind an edit
 * list, the way trim's stream copy leaves them. `reencode: true` writes a
 * frame-exact file without them.
 *
 * Everything but saveReplay and the directory cleanup is pure.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { errorMessage, ScreencastError } from "./errors.js";
import { probeMedia, runCapture, stderrTail } from "./ffmpeg.js";
import { renameWithRetryAsync } from "./fileLock.js";
import { jobTimeoutMs, partialPath } from "./jobs.js";
import { buildConcatArgs, concatListContent } from "./media.js";
import { rand, sequencePattern, stamp } from "./paths.js";
import { isReplayDir, REPLAY_DIR_NAME, replayRoot } from "./replayDir.js";
import { type Quality } from "./targets.js";
import { encodeTail, FASTSTART } from "./encode.js";
import { mapPool } from "./pool.js";
import {
  convertEvents,
  eventPaths,
  formatEventsJsonl,
  readRawEventLog,
  selectEvents,
  summarizeEvents,
  type CaptureFrame,
  type InputEvent,
  type KeyMode,
} from "./events.js";
import { r3 } from "./num.js";

/** Segment length: a save lags the live screen by at most one segment when
 * the in-progress one cannot be used, and the cut snaps to its keyframes. */
export const REPLAY_SEGMENT_SEC = 2;
/** Extra segments kept in the ring beyond the buffer length, so the oldest
 * segment a save reads is never the one ffmpeg reopens next. */
export const REPLAY_SLACK_SEGMENTS = 3;
export const MIN_REPLAY_SEC = 4;
export const MAX_REPLAY_SEC = 3600;

const SEGMENT_PATTERN = "seg%05d.ts";
const SEGMENT_NAME = /^seg(\d{5})\.ts$/;
const LIST_NAME = "segments.csv";
const DIR_NAME = REPLAY_DIR_NAME;

/** A replay session's buffer, stored on its session record. */
export interface ReplayBuffer {
  /** Directory holding the segment ring and its list. */
  dir: string;
  /** Seconds of footage the buffer keeps. */
  bufferSec: number;
  segmentSec: number;
  /** Number of segment files in the ring. */
  wrap: number;
  /** The live input event log, when the session was started with events. */
  events?: { raw: string; keys: KeyMode; startMs: number; frame: CaptureFrame };
}

/** Extra seconds of input events kept beyond the buffer (#258): the segment
 * slack, the live segment, and typing bursts stamped at their start. */
export const REPLAY_EVENT_SLACK_SEC = 60;

/** How often a replay session's event log rotates (#258). The log keeps the
 * current period and the one before, so it always covers the last
 * `bufferSec + slack` seconds and never holds much more than twice that. Pure. */
export function replayEventRotateSec(bufferSec: number): number {
  return bufferSec + REPLAY_EVENT_SLACK_SEC;
}

export { replayRoot };

/** Segments in the ring for a buffer of `bufferSec`. Pure. */
export function replayWrap(bufferSec: number, segmentSec = REPLAY_SEGMENT_SEC): number {
  return Math.ceil(bufferSec / segmentSec) + REPLAY_SLACK_SEGMENTS;
}

/** Validate a requested buffer length and plan its ring. Pure apart from the
 * directory name (it does not create it). */
export function planReplayBuffer(bufferSec: number, segmentSec = REPLAY_SEGMENT_SEC): ReplayBuffer {
  if (!Number.isInteger(bufferSec) || bufferSec < MIN_REPLAY_SEC || bufferSec > MAX_REPLAY_SEC) {
    throw new ScreencastError(
      `replayBufferSec must be an integer from ${MIN_REPLAY_SEC} to ${MAX_REPLAY_SEC} seconds.`,
    );
  }
  return {
    dir: join(replayRoot(), `buf-${stamp()}-${rand(6)}`),
    bufferSec,
    segmentSec,
    wrap: replayWrap(bufferSec, segmentSec),
  };
}

/** The ring's segment list (CSV: name,start,end per completed segment). */
export function segmentListPath(dir: string): string {
  return join(dir, LIST_NAME);
}

/**
 * Turn a recording's ffmpeg args (buildCaptureArgs: inputs, encoder, then
 * `-movflags … <output.mp4>`) into ones that write the segment ring instead.
 * Rewriting the finished vector keeps every input and encoder option the
 * capture builder chooses. Pure.
 */
export function segmentOutputArgs(captureArgs: string[], buf: Pick<ReplayBuffer, "dir" | "segmentSec" | "wrap">): string[] {
  const args = captureArgs.slice(0, -1); // drop the .mp4 output
  const mov = args.indexOf("-movflags");
  if (mov >= 0) args.splice(mov, 2); // fragmented-mp4 flags do not apply to segments
  return [
    ...args,
    // A keyframe on every boundary, so each segment can be cut and joined alone.
    "-force_key_frames", `expr:gte(t,n_forced*${buf.segmentSec})`,
    "-f", "segment",
    "-segment_time", String(buf.segmentSec),
    "-segment_wrap", String(buf.wrap),
    "-segment_list", segmentListPath(buf.dir),
    "-segment_list_type", "csv",
    "-segment_list_size", String(buf.wrap),
    "-segment_format", "mpegts",
    // Write each packet through, so the segment still being written holds the
    // newest frames for a save instead of sitting in a 32 KB buffer.
    "-segment_format_options", "flush_packets=1",
    sequencePattern(buf.dir, SEGMENT_PATTERN),
  ];
}

interface SegmentEntry {
  file: string;
  /** Position in the ring (the number in the file name). */
  index: number;
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
}

/** Parse ffmpeg's CSV segment list, oldest first. A torn last line (the list
 * is being rewritten) is skipped. Pure. */
export function parseSegmentList(csv: string): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const [file = "", s, e] = line.trim().split(",");
    const m = SEGMENT_NAME.exec(file);
    const start = Number(s);
    const end = Number(e);
    if (!m || s === undefined || e === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    out.push({ file, index: Number(m[1]), start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The newest completed segments that together cover `lastSec`, oldest
 * first. Pure. */
export function pickSegments(entries: SegmentEntry[], lastSec: number): SegmentEntry[] {
  const picked: SegmentEntry[] = [];
  let covered = 0;
  for (let i = entries.length - 1; i >= 0 && covered < lastSec; i--) {
    const e = entries[i]!;
    picked.unshift(e);
    covered += e.end - e.start;
  }
  return picked;
}

/** The file ffmpeg is writing now: the ring slot after the newest completed
 * segment. Pure. */
export function liveSegmentFile(entries: SegmentEntry[], wrap: number): string {
  const last = entries.at(-1);
  const index = last ? (last.index + 1) % wrap : 0;
  return `seg${String(index).padStart(5, "0")}.ts`;
}

/** Cut the joined mp4 to its last stretch from `startSec`. The input is an mp4,
 * whose index makes the seek exact (MPEG-TS seeking is not). A stream copy
 * keeps the frames back to the previous keyframe behind an edit list; a
 * re-encode drops them. Pure. */
export function buildReplayCutArgs(
  input: string,
  output: string,
  opts: { startSec: number; reencode?: boolean; quality?: Quality; audio?: boolean },
): string[] {
  const codec = opts.reencode
    ? encodeTail({ quality: opts.quality ?? "standard", audio: opts.audio ? "aac" : "omit" })
    : ["-c", "copy"];
  return [
    "-y", "-v", "error",
    "-ss", String(r3(Math.max(0, opts.startSec))),
    "-i", input,
    ...codec,
    ...FASTSTART,
    output,
  ];
}

/** Events between `from` and `to` (recording seconds), re-timed to start at
 * 0 with the clip. Pure. */
export function sliceEvents(events: InputEvent[], from: number, to: number): InputEvent[] {
  const out = selectEvents(events, { from, to }).map((e) => ({ ...e, t: r3(e.t - from) }));
  // The window in front at the clip's first frame: the last focus change
  // before it, at t = 0, as a recording's own log has (#551).
  const front = events.filter((e) => e.type === "focus" && e.t < from).at(-1);
  if (front && !out.some((e) => e.type === "focus" && e.t === 0)) out.unshift({ ...front, t: 0 });
  return out;
}

/** Copy a file another process may still be writing, up to its size now.
 * fs.copyFile (CopyFileW on Windows) refuses a file open for writing; a read
 * stream shares it. Streamed, so a long buffer (GBs) never blocks the event
 * loop or sits in memory (#293). Returns the bytes copied. */
export async function copyShared(src: string, dst: string, signal?: AbortSignal): Promise<number> {
  const size = (await stat(src)).size;
  if (size === 0) {
    await writeFile(dst, "");
    return 0;
  }
  await pipeline(createReadStream(src, { start: 0, end: size - 1 }), createWriteStream(dst), { signal });
  return (await stat(dst)).size;
}

async function probeStart(ffprobe: string, path: string, signal?: AbortSignal): Promise<number | null> {
  const res = await runCapture(ffprobe, ["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", path], 15_000, { signal });
  const n = Number.parseFloat(res.stdout.trim());
  return res.code === 0 && Number.isFinite(n) ? n : null;
}

interface SaveReplayOptions {
  ffmpeg: string;
  ffprobe: string;
  /** Seconds to keep, counted back from the newest footage. */
  lastSec: number;
  output: string;
  /** Frame-exact re-encode instead of a stream copy (default false). */
  reencode?: boolean;
  quality?: Quality;
  /** Also use the segment ffmpeg is still writing (default true; a stopped
   * buffer has none). */
  live?: boolean;
  signal?: AbortSignal;
  /** The stop's own save, which runs while the buffer is closing. */
  final?: boolean;
}

export interface SaveReplayResult {
  outputPath: string;
  durationSec: number;
  /** The clip's span on the recording's own clock, in seconds. */
  fromSec: number;
  toSec: number;
  segments: number;
  /** True when the in-progress segment was included (the clip runs to now). */
  includesLive: boolean;
  eventsPath?: string;
  events?: Record<string, number>;
}

/** Write the last `lastSec` of a replay buffer to `output`. The buffer keeps
 * running. Throws a ScreencastError when there is no footage yet. */
export async function saveReplay(buf: ReplayBuffer, opts: SaveReplayOptions): Promise<SaveReplayResult> {
  // A stop discards (or saves) the buffer once the saves already running are
  // done; one asked for after that would read a folder about to go (#632).
  if (closing.has(buf.dir) && !opts.final) {
    throw new ScreencastError("This replay buffer is being stopped; save it with stop_recording { saveReplay: true } instead.");
  }
  const run = saveReplayNow(buf, opts);
  const running = inFlight.get(buf.dir) ?? new Set<Promise<unknown>>();
  inFlight.set(buf.dir, running);
  running.add(run);
  try {
    return await run;
  } finally {
    running.delete(run);
    if (running.size === 0 && inFlight.get(buf.dir) === running) inFlight.delete(buf.dir);
  }
}

/** Saves running per buffer folder, which a stop waits for (#632). */
const inFlight = new Map<string, Set<Promise<unknown>>>();
/** Buffer folders whose stop has begun. */
const closing = new Set<string>();

async function saveReplayNow(buf: ReplayBuffer, opts: SaveReplayOptions): Promise<SaveReplayResult> {
  if (!existsSync(buf.dir)) {
    throw new ScreencastError("This replay buffer has been discarded: its segments are gone.");
  }
  const listPath = segmentListPath(buf.dir);
  const entries = existsSync(listPath) ? parseSegmentList(readFileSync(listPath, "utf8")) : [];
  const picked = pickSegments(entries, opts.lastSec);
  // Snapshot first, oldest segment first: ffmpeg reopens the oldest ring
  // slot next, within a couple of seconds.
  const snap = mkdtempSync(join(buf.dir, "save-"));
  try {
    // A few copies at a time (#497); the pool starts them oldest first, so the
    // slot ffmpeg reopens next is still copied before the others.
    const files = await mapPool(picked, async (e, i) => {
      const dst = join(snap, `${String(i).padStart(5, "0")}.ts`);
      await copyShared(join(buf.dir, e.file), dst, opts.signal);
      return dst;
    }, 4);
    let includesLive = false;
    if (opts.live !== false) {
      const src = join(buf.dir, liveSegmentFile(entries, buf.wrap));
      const dst = join(snap, "live.ts");
      if (existsSync(src) && (await copyShared(src, dst, opts.signal)) > 0) {
        // A ring slot still holding a lap-old segment (ffmpeg has not reopened
        // it yet) starts before the newest completed one: leave it out.
        const newest = files.at(-1);
        const [liveStart, lastStart] = await Promise.all([
          probeStart(opts.ffprobe, dst, opts.signal),
          newest ? probeStart(opts.ffprobe, newest, opts.signal) : Promise.resolve(-Infinity),
        ]);
        if (liveStart !== null && lastStart !== null && liveStart > lastStart) {
          files.push(dst);
          includesLive = true;
        }
      }
    }
    if (files.length === 0) {
      throw new ScreencastError(
        "The replay buffer has no footage yet: the first segment is still being written. Try again in a couple of seconds.",
      );
    }
    const listFile = join(snap, "join.txt");
    writeFileSync(listFile, concatListContent(files));
    const joined = join(snap, "joined.mp4");
    const timeout = jobTimeoutMs(opts.lastSec + 2 * buf.segmentSec);
    const join1 = await runCapture(opts.ffmpeg, buildConcatArgs(listFile, joined, { quiet: true }), timeout, { signal: opts.signal });
    if (join1.code !== 0) {
      throw new ScreencastError(`Joining the replay segments failed:\n${stderrTail(join1.stderr, 4)}`);
    }
    // A probe that fails means damaged segments (reported below); a cancel is a cancel.
    const info = await probeMedia(joined, { ffprobe: opts.ffprobe, signal: opts.signal }).catch((err: unknown) => {
      if (opts.signal?.aborted) throw err;
      return null;
    });
    const total = info?.durationSec ?? null;
    if (!total || !(total > 0)) throw new ScreencastError("The joined replay has no duration; the segments may be damaged.");
    const startSec = Math.max(0, total - opts.lastSec);
    // Cut to a partial file and move it into place only when it is complete,
    // so a cancel or a failure leaves no unplayable file at the output (#633).
    const partial = partialPath(opts.output);
    try {
      const cut = await runCapture(
        opts.ffmpeg,
        buildReplayCutArgs(joined, partial, {
          startSec,
          reencode: opts.reencode,
          quality: opts.quality,
          audio: !!info?.audioCodec,
        }),
        timeout,
        { signal: opts.signal },
      );
      if (cut.code !== 0) {
        throw new ScreencastError(`Writing the replay failed:\n${stderrTail(cut.stderr, 4)}`);
      }
      await renameWithRetryAsync(partial, opts.output);
    } finally {
      rmSync(partial, { force: true });
    }
    // The first file's place on the recording clock: its list entry, or (for
    // a live-only save) the end of the newest completed segment.
    const origin = picked[0]?.start ?? entries.at(-1)?.end ?? 0;
    const fromSec = r3(origin + startSec);
    const toSec = r3(origin + total);
    const result: SaveReplayResult = {
      outputPath: opts.output,
      durationSec: r3(total - startSec),
      fromSec,
      toSec,
      segments: files.length,
      includesLive,
    };
    if (buf.events) {
      // Only the clip's window (and a margin) is read and converted, and the
      // log rotates, so this does not grow with the session's length (#258).
      const sinceMs = buf.events.startMs + fromSec * 1000 - REPLAY_EVENT_SLACK_SEC * 1000;
      const raw = readRawEventLog(buf.events.raw, sinceMs);
      const events = sliceEvents(
        convertEvents(raw, { startMs: buf.events.startMs, frame: buf.events.frame }),
        fromSec,
        toSec,
      );
      const { jsonl } = eventPaths(opts.output);
      writeFileSync(jsonl, formatEventsJsonl(events));
      result.eventsPath = jsonl;
      result.events = summarizeEvents(events);
    }
    return result;
  } finally {
    rmSync(snap, { recursive: true, force: true });
  }
}

/** Create a buffer's directory (fresh). */
export function prepareReplayDir(buf: ReplayBuffer): void {
  mkdirSync(buf.dir, { recursive: true });
}

/** Empty the segment ring (the files and their list) but keep the directory,
 * which also holds the live event log: for a capture restarted in it (#253). */
export function resetReplaySegments(buf: Pick<ReplayBuffer, "dir">): void {
  let names: string[];
  try {
    names = readdirSync(buf.dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (SEGMENT_NAME.test(name) || name === LIST_NAME) rmSync(join(buf.dir, name), { force: true });
  }
}

/** Delete a buffer's segments. Never throws. */
export function discardReplay(buf: Pick<ReplayBuffer, "dir">): boolean {
  // Only ever a replay buffer folder: the name can come from the registry.
  if (!isReplayDir(buf.dir)) return false;
  try {
    rmSync(buf.dir, { recursive: true, force: true });
    return !existsSync(buf.dir);
  } catch {
    return false;
  }
}

/** Disk a buffer's segments use now, in bytes. */
export function replayDiskBytes(buf: Pick<ReplayBuffer, "dir">): number {
  let total = 0;
  try {
    for (const name of readdirSync(buf.dir)) {
      try {
        const st = statSync(join(buf.dir, name));
        if (st.isFile()) total += st.size;
      } catch {
        /* rotated away meanwhile */
      }
    }
  } catch {
    /* gone */
  }
  return total;
}

/** Names of the replay buffer directories under `root` now. */
export function replayDirNames(root: string = replayRoot()): string[] {
  try {
    return readdirSync(root).filter((name) => DIR_NAME.test(name));
  } catch {
    return [];
  }
}

/**
 * Remove replay buffers no live recording owns: left by a crash, a stop whose
 * save failed, or a session that ended on its own. Runs at server start;
 * `keep` holds the directories of sessions still recording, and `only`, when
 * given, limits it to the names that existed at boot (#358). Returns how many
 * were removed. Only buf-* directories are touched.
 */
export function cleanupReplayDirs(keep: Iterable<string>, root: string = replayRoot(), only?: ReadonlySet<string>): number {
  const keepSet = new Set([...keep].map((d) => d.toLowerCase()));
  let removed = 0;
  for (const name of replayDirNames(root)) {
    if (only && !only.has(name)) continue;
    const dir = join(root, name);
    if (keepSet.has(dir.toLowerCase())) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      /* locked: try again next start */
    }
  }
  return removed;
}

/** What stopping a replay session did with its buffer. */
export interface ReplayStopResult {
  saved: boolean;
  discarded: boolean;
  save?: SaveReplayResult;
  error?: string;
}

/** The session record's event-log entry for a replay saved with its events,
 * as a patch: a replay session keeps its logger under `replay.events`, so
 * without this read_events, step_guide and bug_report called with the
 * sessionId find no log although it sits beside the saved file (#451). Pure. */
export function replayEventsPatch(
  buf: ReplayBuffer,
  stop: ReplayStopResult | undefined,
): { events?: { path: string; keys: KeyMode; summary?: Record<string, number> } } {
  const path = stop?.save?.eventsPath;
  if (!path || !buf.events) return {};
  return { events: { path, keys: buf.events.keys, ...(stop.save?.events ? { summary: stop.save.events } : {}) } };
}

/**
 * Finish a stopped replay session's buffer: with `save`, write the whole
 * buffer to `output` first. The buffer is discarded unless a requested save
 * failed (it is kept so the caller can retry). Never throws.
 */
export async function finishReplay(
  buf: ReplayBuffer,
  opts: { save: boolean; output: string; quality?: Quality; tools?: () => { ffmpeg: string; ffprobe: string } },
): Promise<ReplayStopResult> {
  // A save_replay already running finishes first: its clip is kept, and
  // its open files no longer hold the folder the discard removes (#632).
  closing.add(buf.dir);
  try {
    await Promise.allSettled([...(inFlight.get(buf.dir) ?? [])]);
    if (!opts.save) return { saved: false, discarded: discardReplay(buf) };
    try {
      const tools = opts.tools?.();
      if (!tools) throw new ScreencastError("ffmpeg is not available to save the replay buffer.");
      const save = await saveReplay(buf, { ...tools, lastSec: buf.bufferSec, output: opts.output, quality: opts.quality, live: false, final: true });
      return { saved: true, discarded: discardReplay(buf), save };
    } catch (err) {
      return { saved: false, discarded: false, error: errorMessage(err) };
    }
  } finally {
    closing.delete(buf.dir);
  }
}
