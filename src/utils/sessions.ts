/**
 * Recording session registry.
 *
 * Sessions are tracked both in memory (with a live child-process handle for
 * graceful stop) and on disk (sessions.json) so that:
 *   - stop/list/get survive within a server run, and
 *   - a crash leaves a durable record the next boot can reconcile (orphan
 *     reaping), ensuring no ffmpeg child silently outlives the server.
 *
 * The child handle is intentionally NOT persisted; only the pid is. The
 * reaping rules live in orphans.ts (pure, so unit-tested without real
 * processes), pid metadata in processes.ts, and the registry lock in
 * fileLock.ts (#360); this module re-exports them.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, statSync, rmSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { errorMessage, ScreencastError } from "./errors.js";
import type { Quality } from "./targets.js";
import { WGC_WINDOW_CLOSED_EXIT } from "./wgc.js";
import type { ReplayBuffer } from "./replay.js";
import type { Marker } from "./chapters.js";
import type { VideoEncoder } from "./gpu.js";
import type { SegmentCapture, SegmentState, WebcamInfo } from "./pause.js";
import type { PerfSummary } from "./perf.js";

// Split out (#360); re-exported so existing importers keep one entry point.
export * from "./processes.js";
export * from "./orphans.js";
export { LOCK_STALE_MS, LOCK_WAIT_MS, isLockStale, breakStaleLock, withRegistryLock } from "./fileLock.js";
import { isAlive, killPid, processInfo, processInfoAsync } from "./processes.js";
import { classifyOrphan, isForeignLiveRecording, isOwnRecorder, isOwnRecorderAsync, ownerAlive } from "./orphans.js";
import { isLive, type SessionStatus } from "./sessionTypes.js";
import { LOCK_WAIT_MS, renameWithRetry, withRegistryLock } from "./fileLock.js";
import { isReplayDir } from "./replayDir.js";
import { partsDir } from "./sidecars.js";
import { isNetworkPath } from "./paths.js";
import { basename as pathBasename, resolve as resolvePath, sep } from "node:path";

/** The capture backends, in the order start_recording lists them; declared
 * here once and re-exported by startPlan (#480). */
export const CAPTURE_BACKENDS = ["gdigrab", "wgc", "ddagrab"] as const;
export type CaptureBackend = (typeof CAPTURE_BACKENDS)[number];

/** Cap on retained finished records, so the registry does not grow without
 * bound. Active ("recording") records are always kept. */
export const MAX_FINISHED_RECORDS = 100;

/** Why this instance is quitting a session's capture (#483). */
type QuitReason = "pause" | "stop";

export { isLive, type SessionStatus };

/** Why a recording ended: an explicit stop_recording, the maxDurationSec cap,
 * an ffmpeg crash, the server shutting down (client disconnect / signal), or
 * the recorded window closing (wgc, #240). */
export type EndReason = "stopped" | "max_duration" | "crashed" | "shutdown" | "window_closed";

export interface SessionRecord {
  id: string;
  target: string;
  /** A name the caller gave it (#366), for list_sessions query. */
  label?: string;
  outputPath: string;
  fps: number;
  quality: Quality;
  pid: number | null;
  /** The node process (server instance) that created this record. Used so a
   * second server instance does not reap a recording owned by a still-live one. */
  serverPid?: number;
  /** When that server process started, and its image name (node.exe), so a
   * crashed server's pid recycled by another process is not mistaken for a
   * live owner (#185). Absent on older records. */
  serverStartedAt?: string;
  serverImage?: string;
  status: SessionStatus;
  startedAt: string;
  stoppedAt?: string;
  durationSec?: number;
  /** Capture cap passed to ffmpeg as -t (0 / absent = unlimited). */
  maxDurationSec?: number;
  endReason?: EndReason;
  error?: string;
  /** For window: targets, the title of the window actually recorded (#89). */
  matchedWindow?: string;
  /** Capture backend: the screen rectangle (gdigrab) or the window itself
   * through Windows Graphics Capture (wgc, #113). Absent on older records. */
  backend?: CaptureBackend;
  /** Video encoder (#199): libx264, or a hardware one. Absent = x264. */
  encoder?: VideoEncoder;
  /** How to start another segment after pause_recording (#200). */
  capture?: SegmentCapture;
  /** Frame counts from the capture's stats line, summed over its parts
   * (#464). Absent when the capture printed none (the WGC recorder). */
  captureStats?: { frames: number; dropped: number; duplicated: number };
  /** The recorded segments (#200): finished parts and the one running now. */
  segments?: SegmentState;
  /** Webcam sidecar (#200). */
  webcam?: WebcamInfo;
  /** Image name of the process behind `pid` (ffmpeg.exe, or node.exe for the
   * wgc recorder), checked before a kill by pid (#182). Absent on older
   * records; see expectedImage. */
  processImage?: string;
  /** When the process behind `pid` was spawned (epoch ms), so a pid recycled
   * by a later process is never killed as the recorder (#284). Absent on
   * older records. */
  pidSpawnedAt?: number;
  /** Input event log (#118), when the recording was started with events: true. */
  events?: {
    path: string;
    keys: "masked" | "shortcuts";
    /** While it runs (#527): the helper's raw log and the capture's frame,
     * so read_events can convert what is logged so far. */
    raw?: string;
    /** events.ts CaptureFrame: the video's desktop position and size. */
    frame?: { x: number; y: number; w: number; h: number };
    count?: number;
    summary?: Record<string, number>;
    error?: string;
  };
  /** CPU and memory sampled during the recording (#335). */
  perf?: { path: string; summary?: PerfSummary; error?: string };
  /** App logs followed during the recording (#334), on the video clock. */
  logs?: { path: string; sources: string[]; count?: number; errors?: number; error?: string };
  /** Clips saveWhen wrote from the replay buffer (#356), oldest first. */
  autoSaves?: Array<{ at: string; outputPath?: string; durationSec?: number; error?: string }>;
  /** Why stopWhen or saveWhen cannot check the screen, once its check has
   * failed several polls in a row (#571). */
  watchError?: string;
  /** Epoch ms of the first captured frame (ffmpeg's input start), the zero of
   * the video clock that add_marker stamps markers on (#174). */
  videoStartMs?: number;
  /** Labelled moments from add_marker, in video seconds, in time order (#174). */
  markers?: Marker[];
  /** Rolling replay buffer (#197), when started with replayBufferSec. The
   * recording writes a segment ring here instead of outputPath; save_replay
   * keeps the last N seconds, and stop_recording { save: true } writes the
   * whole buffer to outputPath. */
  replay?: ReplayBuffer;
}

/** Classify a recorder exit nobody asked for. Non-zero is a crash; the wgc
 * window-closed code is its own reason; a clean exit is the maxDurationSec cap
 * only once the cap could actually have been reached (#240). Pure. */
export function classifyUnrequestedExit(opts: {
  code: number | null;
  backend: CaptureBackend;
  maxDurationSec: number;
  elapsedMs: number;
}): { status: "stopped" | "failed"; endReason: EndReason } {
  const { code, backend, maxDurationSec, elapsedMs } = opts;
  if (backend === "wgc" && code === WGC_WINDOW_CLOSED_EXIT) return { status: "stopped", endReason: "window_closed" };
  if (code !== 0 && code !== null) return { status: "failed", endReason: "crashed" };
  const capReached = maxDurationSec > 0 && elapsedMs >= maxDurationSec * 1000 - 2000;
  return { status: "stopped", endReason: capReached ? "max_duration" : "stopped" };
}

/** An ended record whose parts another server process was still joining
 * (#636): stopped, parts waiting, and not this process's own join. */
function strandedJoin(record: SessionRecord): boolean {
  const s = record.segments;
  return (
    !isLive(record.status) &&
    !!s && s.parts.length > 0 && !s.joined && !s.abandoned &&
    record.serverPid !== undefined && record.serverPid !== process.pid
  );
}

/** Whether a session is live: a recording's capture process, or for a
 * paused one (no capture process) the server that holds it. get_session and
 * list_sessions both answer with this (#489). */
export function sessionAlive(record: Pick<SessionRecord, "status" | "pid" | "serverPid">): boolean {
  if (record.status === "recording") return isAlive(record.pid);
  if (record.status === "paused") return isAlive(record.serverPid ?? null);
  return false;
}

/** Keep every active recording plus the most recent MAX_FINISHED_RECORDS
 * finished records (newest first), so the registry stays bounded. Pure. */
export function pruneRecords(records: SessionRecord[]): SessionRecord[] {
  const active = records.filter((r) => isLive(r.status));
  const finished = records
    .filter((r) => !isLive(r.status))
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
    .slice(0, MAX_FINISHED_RECORDS);
  return [...active, ...finished];
}

/**
 * A record as read from the registry file, with the fields that decide what
 * is deleted or killed held to what this server writes there (the file can
 * be edited by anything that can write SCREENCAST_HOME): a replay folder must
 * be one under SCREENCAST_HOME/replay, a recorder image ffmpeg or node, and
 * every part the output itself or inside its parts folder. A field that fails
 * is dropped, which turns the action off rather than aiming it elsewhere.
 */
export function checkDiskRecord(r: SessionRecord): SessionRecord {
  const out: SessionRecord = { ...r };
  // Sidecar paths on a network share are never this server's: drop them
  // rather than let a later read contact that host.
  const remote = (p: unknown) => typeof p === "string" && isNetworkPath(p);
  if (out.events && (remote(out.events.path) || remote(out.events.raw))) delete out.events;
  if (out.perf && remote(out.perf.path)) delete out.perf;
  if (out.logs && remote(out.logs.path)) delete out.logs;
  if (out.webcam && remote(out.webcam.path)) delete out.webcam;
  if (out.replay !== undefined && !(out.replay && isReplayDir(out.replay.dir))) delete out.replay;
  const image = out.processImage;
  const recorderImage =
    typeof image === "string" && (/^(?:ffmpeg[\w.-]*|node)\.exe$/i.test(image) || image.toLowerCase() === pathBasename(process.execPath).toLowerCase());
  if (image !== undefined && !recorderImage) {
    delete out.processImage;
  }
  if (out.segments !== undefined) {
    const output = typeof out.outputPath === "string" ? resolvePath(out.outputPath) : null;
    const dir = output ? resolvePath(partsDir(output)) + sep : null;
    const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const ok = (p: unknown): boolean => {
      if (typeof p !== "string" || output === null || dir === null) return false;
      const full = fold(resolvePath(p));
      return full === fold(output) || full.startsWith(fold(dir));
    };
    const partOk = (p: { path?: unknown; webcamPath?: unknown } | undefined): boolean => !!p && ok(p.path) && (p.webcamPath === undefined || ok(p.webcamPath));
    const parts = Array.isArray(out.segments?.parts) ? out.segments.parts.filter(partOk) : [];
    const current = out.segments?.current && partOk(out.segments.current) ? out.segments.current : undefined;
    out.segments = { ...out.segments, parts, ...(current ? { current } : {}) };
    if (!current) delete out.segments.current;
  }
  return out;
}

export class SessionStore {
  private records = new Map<string, SessionRecord>();
  /** Fields this instance created or changed since its last write, by id. Only
   * these override the on-disk copy, field by field: every other record and
   * field is taken from disk, so a stale copy never undoes another instance's
   * update (#55, #235). */
  private pending = new Map<string, Partial<SessionRecord>>();
  /** Records this instance deleted, kept out of the next write (#321). */
  private removed = new Set<string>();
  /** Changes computed from the current on-disk record at write time, under
   * the lock, so an element another instance added to the same list field
   * is kept (#628). */
  private mutators = new Map<string, Array<(cur: SessionRecord) => Partial<SessionRecord>>>();
  /** Ids this instance created and has not written yet: the only records a
   * patch may re-create when the disk lacks them (#629). */
  private fresh = new Set<string>();
  /** Identity of the registry file as last read or written, so get()/list()
   * re-read it only when another instance has replaced it (#235). */
  private seen: string | null = null;
  private children = new Map<string, ChildProcess>();
  /** Ids whose capture this instance is quitting, and why (pause or stop), so
   * the child's exit handler does not misread the clean exit (#483). */
  private quitting = new Map<string, QuitReason>();
  private quitAt = new Map<string, number>();
  /** Called after every write, e.g. to tell MCP clients the session
   * resources changed (#126). */
  private listeners: Array<() => void> = [];

  constructor(
    private readonly path: string,
    private readonly lockWaitMs = LOCK_WAIT_MS,
  ) {}

  /** Run `cb` after each registry write. A throwing listener is ignored.
   * Returns a function that removes it (#489). */
  onChange(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      const i = this.listeners.indexOf(cb);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  /** Read the on-disk records, tolerating a missing or corrupt file. A corrupt
   * registry is copied to .bak for inspection instead of silently discarded -
   * it may hold "recording" entries whose ffmpeg would otherwise never be
   * reaped.
   *
   * `forWrite`: what a write builds on (#457). A file that exists but cannot
   * be read right now (held open, EBUSY, EACCES) throws, so the change stays
   * pending like a busy lock; and a corrupt one gives our last good view, not
   * nothing, so the write does not drop every record without a pending change. */
  private readDisk(forWrite = false): Map<string, SessionRecord> {
    if (!existsSync(this.path)) return new Map();
    try {
      return this.parseDisk();
    } catch (err) {
      if (forWrite && !(err instanceof SyntaxError)) {
        throw new ScreencastError(`Could not read the session registry ${this.path}: ${errorMessage(err)}`);
      }
      try {
        copyFileSync(this.path, `${this.path}.bak`);
        process.stderr.write(
          forWrite
            ? `Session registry was unreadable; saved a copy to ${this.path}.bak and rewrote it from this server's view.
`
            : `Session registry was unreadable; saved a copy to ${this.path}.bak and starting fresh.
`,
        );
      } catch {
        /* best effort */
      }
      return forWrite ? new Map(this.records) : new Map();
    }
  }

  /** Parse the registry file; throws if it is missing or unreadable. */
  private parseDisk(): Map<string, SessionRecord> {
    const data: unknown = JSON.parse(readFileSync(this.path, "utf8"));
    // Not a list at all is a corrupt registry, like text that does not parse.
    if (!Array.isArray(data)) throw new SyntaxError("The session registry is not a list.");
    // One entry of the wrong shape is skipped, not a reason to call the whole
    // registry corrupt (#502). The status is not checked against the known
    // set: a record a newer version wrote must survive this one's rewrite.
    const records = data
      .filter((r): r is SessionRecord => !!r && typeof r === "object" && typeof (r as SessionRecord).id === "string" && typeof (r as SessionRecord).status === "string")
      // A recording on a network share is never one this server wrote.
      .filter((r) => typeof r.outputPath !== "string" || !isNetworkPath(r.outputPath))
      .map(checkDiskRecord);
    return new Map(records.map((r) => [r.id, r]));
  }

  /** The registry file's identity: every write replaces it by rename, so a
   * new file id (or size/mtime) means another instance wrote it. */
  private signature(): string | null {
    try {
      const s = statSync(this.path, { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}`;
    } catch {
      return null;
    }
  }

  /** Lay this instance's unwritten changes over the on-disk records, field by
   * field. A record the disk no longer has comes back only if this instance
   * created it or runs its capture: otherwise another instance deleted it, and
   * a late patch must not re-create it (#629). */
  private overlay(disk: Map<string, SessionRecord>): Map<string, SessionRecord> {
    for (const id of new Set([...this.pending.keys(), ...this.mutators.keys()])) {
      const own = this.fresh.has(id) || this.children.has(id) || this.paused.has(id);
      const base = disk.get(id) ?? (own ? this.records.get(id) : undefined);
      if (!base) continue;
      let next: SessionRecord = { ...base, ...this.pending.get(id) };
      for (const fn of this.mutators.get(id) ?? []) next = { ...next, ...fn(next) };
      disk.set(id, next);
    }
    for (const id of this.removed) disk.delete(id);
    return disk;
  }

  /** Pick up records another server instance started, stopped, or updated
   * since we last looked (#235). Cheap when nothing changed (one stat). A read
   * that fails (the file mid-replace, or corrupt) keeps the current view;
   * load() and persist() deal with a corrupt file. */
  private refresh(): void {
    const sig = this.signature();
    if (sig === this.seen) return;
    let disk: Map<string, SessionRecord>;
    try {
      disk = sig === null ? new Map() : this.parseDisk();
    } catch {
      return;
    }
    this.seen = sig;
    this.keepOwnCapture(disk);
    this.records = new Map(pruneRecords([...this.overlay(disk).values()]).map((r) => [r.id, r]));
  }

  /** A session this process paused resumes from the capture plan it made,
   * held in memory, never from the copy on disk: the plan becomes ffmpeg's
   * arguments. Its output and sidecar paths, which resume, the segment join
   * and a replay save write to, come from memory too, for every session this
   * process runs or paused. */
  private keepOwnCapture(disk: Map<string, SessionRecord>): void {
    const own = new Set([...this.paused, ...this.children.keys()]);
    for (const id of own) {
      const mine = this.records.get(id);
      // Missing from disk too (dropped as unusable): this process's copy stands.
      const theirs = disk.get(id) ?? mine;
      if (!theirs || !mine) continue;
      const kept: SessionRecord = { ...theirs, outputPath: mine.outputPath };
      for (const key of ["webcam", "replay", "events", "perf", "logs"] as const) {
        if (mine[key] !== undefined) (kept as unknown as Record<string, unknown>)[key] = mine[key];
      }
      if (this.paused.has(id)) kept.capture = mine.capture;
      disk.set(id, kept);
    }
  }

  load(): void {
    // Read under the lock too: on Windows a writer's rename over the file
    // fails while any other process has it open for reading. If the lock
    // stays busy, read anyway: a read cannot lose a record, and the writer's
    // rename is retried.
    const read = () => {
      const disk = this.readDisk();
      this.seen = this.signature();
      return disk;
    };
    let disk: Map<string, SessionRecord>;
    try {
      disk = withRegistryLock(this.path, read, this.lockWaitMs);
    } catch (err) {
      process.stderr.write(`${errorMessage(err)} Reading the session registry without the lock.\n`);
      disk = read();
    }
    this.records = new Map(pruneRecords([...this.overlay(disk).values()]).map((r) => [r.id, r]));
  }

  persist(): void {
    // Under the registry lock: re-read the file, overlay only the fields this
    // instance changed (anything else on disk is newer than our copy), prune,
    // and write atomically (temp + rename) so a kill mid-write cannot corrupt
    // the file. Our view is then refreshed from what was written. A lock that
    // stays busy throws and leaves the changes pending for the next write.
    withRegistryLock(
      this.path,
      () => {
        const pruned = pruneRecords([...this.overlay(this.readDisk(true)).values()]);
        const tmp = `${this.path}.${process.pid}.tmp`;
        try {
          writeFileSync(tmp, JSON.stringify(pruned, null, 2));
          renameWithRetry(tmp, this.path);
        } catch (err) {
          // A failed write or rename (a held sessions.json, a full disk) left
          // a stray, maybe partial, temp file behind (#601).
          rmSync(tmp, { force: true });
          throw err;
        }
        this.seen = this.signature();
        this.records = new Map(pruned.map((r) => [r.id, r]));
        this.pending.clear();
        this.removed.clear();
        this.mutators.clear();
        this.fresh.clear();
      },
      this.lockWaitMs,
    );
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        /* a listener must not break a registry write */
      }
    }
  }

  /** Register a new session. If the write fails the session is dropped again,
   * so a recording the caller then abandons does not linger in our view. */
  create(record: SessionRecord): void {
    this.records.set(record.id, record);
    this.pending.set(record.id, record);
    this.fresh.add(record.id);
    try {
      this.persist();
    } catch (err) {
      this.records.delete(record.id);
      this.pending.delete(record.id);
      this.fresh.delete(record.id);
      throw err;
    }
  }

  /** Delete finished records from the registry (#321). A failed write puts
   * them back in this instance's view and rethrows. */
  remove(ids: readonly string[]): void {
    const before = ids.flatMap((id) => {
      const r = this.records.get(id);
      return r ? [r] : [];
    });
    for (const id of ids) {
      this.removed.add(id);
      this.pending.delete(id);
      this.records.delete(id);
    }
    try {
      this.persist();
    } catch (err) {
      for (const id of ids) this.removed.delete(id);
      for (const r of before) this.records.set(r.id, r);
      throw err;
    }
  }

  get(id: string): SessionRecord | undefined {
    this.refresh();
    return this.records.get(id);
  }

  list(): SessionRecord[] {
    this.refresh();
    return [...this.records.values()].sort((a, b) =>
      a.startedAt < b.startedAt ? 1 : -1,
    );
  }

  /** Apply `patch` to a session. Only the patched fields are written over the
   * current on-disk record, so fields another instance changed meanwhile
   * survive (#235). */
  update(id: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    let cur = this.records.get(id);
    if (!cur) {
      this.refresh(); // started by another instance since we last looked
      cur = this.records.get(id);
    }
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    this.records.set(id, next);
    this.pending.set(id, { ...this.pending.get(id), ...patch });
    this.persist();
    return this.records.get(id) ?? next;
  }

  /** Change a session from its current value on disk, read under the
   * registry lock at write time, so a list field (markers) another instance
   * changed meanwhile is extended rather than overwritten (#628). `fn` may run
   * more than once and must not have side effects. */
  mutate(id: string, fn: (cur: SessionRecord) => Partial<SessionRecord>): SessionRecord | undefined {
    let cur = this.records.get(id);
    if (!cur) {
      this.refresh();
      cur = this.records.get(id);
    }
    if (!cur) return undefined;
    const fns = this.mutators.get(id) ?? [];
    fns.push(fn);
    this.mutators.set(id, fns);
    this.records.set(id, { ...cur, ...fn(cur) });
    try {
      this.persist();
    } catch (err) {
      fns.splice(fns.indexOf(fn), 1);
      if (!fns.length) this.mutators.delete(id);
      this.records.set(id, cur);
      throw err;
    }
    return this.records.get(id);
  }

  /** update() for event handlers: a failed registry write (a full disk, a
   * locked sessions.json) is logged instead of thrown, because a throw from a
   * child-process or finalizer callback would crash the server (#207). */
  tryUpdate(id: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    try {
      return this.update(id, patch);
    } catch (err) {
      process.stderr.write(
        `Could not save session ${id}: ${errorMessage(err)}\n`,
      );
      return undefined;
    }
  }

  attachChild(id: string, child: ChildProcess): void {
    this.children.set(id, child);
  }

  getChild(id: string): ChildProcess | undefined {
    return this.children.get(id);
  }

  /** Forget a session's child handle. With `child`, only while that child is
   * still the attached one: a stale child's exit must not drop the handle of
   * the capture that replaced it (#252). */
  detachChild(id: string, child?: ChildProcess): void {
    if (child && this.children.get(id) !== child) return;
    this.children.delete(id);
  }

  /** Ids of recordings this instance owns a live child handle for, plus the
   * ones it paused (#200): shutdown finalizes both. */
  activeIds(): string[] {
    return [
      ...[...this.children.keys()].filter((id) => this.records.get(id)?.status === "recording"),
      ...[...this.paused].filter((id) => this.records.get(id)?.status === "paused" && !this.children.has(id)),
    ];
  }

  /** Sessions this instance paused and can resume (its event logger and
   * capture settings live here). */
  private paused = new Set<string>();

  markPaused(id: string): void {
    this.paused.add(id);
  }

  ownsPaused(id: string): boolean {
    return this.paused.has(id);
  }

  clearPaused(id: string): void {
    this.paused.delete(id);
  }

  /** This instance is quitting the session's capture, for a pause or a stop
   * (#483). The capture's exit handler reads it: a pause's exit is not the
   * end of the session, and a stop records the final state itself. One fact
   * where a module-level "pausing" set and this store's "stopping" set used
   * to be written side by side. */
  beginQuit(id: string, why: QuitReason): void {
    this.quitting.set(id, why);
    this.quitAt.set(id, Date.now());
  }

  endQuit(id: string): void {
    this.quitting.delete(id);
    this.quitAt.delete(id);
  }

  /** When the capture being quit now was told to stop (ms), if it is: the
   * video ends there although the record says "recording" until the stop
   * or pause has finished (#634). */
  quitStartedAt(id: string): number | undefined {
    return this.quitAt.get(id);
  }

  /** Why the capture is being quit now, if it is. */
  quitReason(id: string): QuitReason | undefined {
    return this.quitting.get(id);
  }

  /** A pause or stop is quitting the capture: its exit is not a crash. */
  isStopping(id: string): boolean {
    return this.quitting.has(id);
  }

  /** When each session's capture finally ends (not at a pause), per store
   * (#483): it was a process-wide map keyed by id alone. */
  private ends = new Map<string, { promise: Promise<void>; resolve: () => void }>();

  private endEntry(id: string): { promise: Promise<void>; resolve: () => void } {
    let e = this.ends.get(id);
    if (!e) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      e = { promise, resolve };
      this.ends.set(id, e);
    }
    return e;
  }

  /** Resolves when the session's last segment has ended (not at a pause): the
   * event log converts then. */
  sessionEnded(id: string): Promise<void> {
    return this.endEntry(id).promise;
  }

  /** Work that finishes a session's sidecars after ffmpeg exits (the event
   * log, app logs, perf samples), per store (#483). */
  private finalizers = new Map<string, Promise<void>>();

  /** Track work that finishes a session's sidecars; several (the event log,
   * app logs) combine into one wait. */
  trackFinalizer(id: string, work: Promise<void>): void {
    const prev = this.finalizers.get(id);
    const done = prev ? Promise.all([prev, work]).then(() => {}) : work;
    this.finalizers.set(id, done);
    void done.finally(() => {
      if (this.finalizers.get(id) === done) this.finalizers.delete(id);
    });
  }

  /** Wait for the session's finalizers, at most `timeoutMs`: stop_recording
   * reports the finished event log instead of racing it. */
  async whenFinalized(id: string, timeoutMs = 10_000): Promise<void> {
    const done = this.finalizers.get(id);
    if (!done) return;
    await Promise.race([done, new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  /** Mark the session's capture as over. Idempotent. */
  endSession(id: string): void {
    this.endEntry(id).resolve();
    // Keep the resolved entry briefly so a late sessionEnded() still resolves.
    setTimeout(() => this.ends.delete(id), 60_000).unref?.();
  }

  /**
   * Reconcile persisted "recording" sessions at boot: kill any ffmpeg child
   * that outlived the previous server, and mark records accordingly. Returns
   * the ids that were reaped.
   */
  reapOrphans(
    opts: {
      ids?: ReadonlySet<string>;
      owners?: Map<number, ReturnType<typeof processInfo>>;
      /** Per record id, whether its pid is still its own recorder, read ahead
       * without blocking (#603); read synchronously when missing. */
      ownRecorders?: ReadonlyMap<string, boolean>;
    } = {},
  ): string[] {
    this.refresh();
    const reaped: string[] = [];
    const owners = opts.owners ?? new Map<number, ReturnType<typeof processInfo>>();
    for (const record of this.records.values()) {
      if (!isLive(record.status)) {
        // An ended recording whose server exited during its own join (a cap
        // or a closed window after a resume): no join is coming (#636).
        if (strandedJoin(record) && !ownerAlive(record, owners)) {
          const patch: Partial<SessionRecord> = {
            segments: { ...record.segments!, abandoned: true },
            error: `The server exited while joining this recording's parts; ${record.outputPath} holds only the first one. The parts: ${record.segments!.parts.map((p) => p.path).join(", ")}.`,
          };
          this.records.set(record.id, { ...record, ...patch });
          this.pending.set(record.id, { ...this.pending.get(record.id), ...patch });
        }
        continue;
      }
      if (opts.ids && !opts.ids.has(record.id)) continue;
      // Never reap a recording owned by another still-live server instance:
      // that would kill its active capture. Leave the record untouched.
      if (isForeignLiveRecording(record, process.pid, ownerAlive(record, owners))) {
        continue;
      }
      const alive = isAlive(record.pid);
      const verdict = classifyOrphan(record, alive);
      if (verdict.reaped && record.pid !== null) {
        if (opts.ownRecorders?.get(record.id) ?? isOwnRecorder(record)) killPid(record.pid);
        reaped.push(record.id);
      }
      const patch: Partial<SessionRecord> = {
        status: verdict.status,
        ...(record.stoppedAt ? {} : { stoppedAt: new Date().toISOString() }),
        ...(verdict.status === "orphaned"
          ? { error: "Reaped on server restart (recording was interrupted)." }
          : {}),
        // Parts the exited server never joined: no join is pending now (#620).
        ...(record.segments && record.segments.parts.length > 0 && !record.segments.joined ? { segments: { ...record.segments, abandoned: true } } : {}),
        ...(record.status === "paused"
          ? {
              endReason: "shutdown" as const,
              error: `The server exited while this recording was paused; its parts were not joined (${record.segments?.parts.map((p) => p.path).join(", ") ?? record.outputPath}).`,
            }
          : {}),
        // A resumed recording whose owner exited before the stop joined its
        // segments (a shutdown cap, a crash): outputPath holds only the first
        // part, so say so instead of reporting a clean stop (#345).
        ...(record.status === "recording" && (record.segments?.parts.length ?? 0) > 0
          ? {
              endReason: "shutdown" as const,
              error: `The server exited before this recording's segments were joined; ${record.outputPath} holds only the first one. The parts: ${[
                ...(record.segments?.parts.map((p) => p.path) ?? []),
                ...(record.segments?.current ? [record.segments.current.path] : []),
              ].join(", ")}.`,
            }
          : {}),
      };
      this.records.set(record.id, { ...record, ...patch });
      this.pending.set(record.id, { ...this.pending.get(record.id), ...patch });
    }
    if (this.records.size > 0) this.persist();
    return reaped;
  }

  /** Ids of the live records now: what boot reaping may touch. */
  liveIds(): Set<string> {
    return new Set(this.list().flatMap((r) => (isLive(r.status) ? [r.id] : [])));
  }

  /**
   * reapOrphans for the records in `ids`, without blocking the event loop on
   * PowerShell (#358): the owner details of foreign live servers are read
   * asynchronously first, so the server can answer initialize meanwhile. Only
   * records that existed at boot are passed, so a recording this server
   * starts in the meantime is never taken for an orphan.
   */
  async reapOrphansAsync(ids: ReadonlySet<string>): Promise<string[]> {
    const pids = new Set<number>();
    for (const r of this.list()) {
      const pid = r.serverPid;
      if ((ids.has(r.id) || strandedJoin(r)) && pid !== undefined && pid !== process.pid && isAlive(pid)) pids.add(pid);
    }
    const owners = new Map(await Promise.all([...pids].map(async (pid) => [pid, await processInfoAsync(pid)] as const)));
    // Which orphaned pids are still our recorder, decided off the event loop
    // in parallel instead of one tasklist and PowerShell run each (#603).
    const candidates = this.list().filter((r) => ids.has(r.id) && isLive(r.status) && r.pid !== null && isAlive(r.pid));
    const ownRecorders = new Map(await Promise.all(candidates.map(async (r) => [r.id, await isOwnRecorderAsync(r)] as const)));
    return this.reapOrphans({ ids, owners, ownRecorders });
  }
}
