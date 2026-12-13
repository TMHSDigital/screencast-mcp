/**
 * Retention for files the server keeps under SCREENCAST_HOME (#209, #413).
 *
 * Screenshots and sampled frames pile up: every screenshot, sample_frames,
 * and contact_sheet call writes files, and they can show whatever was on
 * screen. With SCREENCAST_RETENTION_DAYS set, files in screenshots/ and
 * frames/ older than that are deleted, along with leftover raw event logs in
 * recordings/ and index_recording's text timelines (`*.index.json`, which
 * hold the recording's screen text, #266) in recordings/, edits/, and
 * edits/indexes/. An index is derived data: index_recording rebuilds it.
 *
 * Edits are the user's work, so they have their own opt-in setting:
 * SCREENCAST_EDITS_RETENTION_DAYS deletes files in edits/ older than that,
 * except an output whose `.edit.json` or markers sidecar was touched more
 * recently (it is still being worked on). Recordings are never deleted, and
 * nothing outside SCREENCAST_HOME is touched. Both are off by default.
 *
 * The prune runs after the server connects and then once a day, so a server
 * left running for days (Claude Desktop) keeps pruning.
 */
import { lstat, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { homeRoot } from "./paths.js";
import { markersPath } from "./chapters.js";
import { editSpecPath } from "./editSpec.js";
import { errorMessage } from "./errors.js";
import { FULL_NAME_KINDS, MEDIA_EXT } from "./sidecars.js";

export const RETENTION_ENV = "SCREENCAST_RETENTION_DAYS";
export const EDITS_RETENTION_ENV = "SCREENCAST_EDITS_RETENTION_DAYS";
/** How often a running server prunes again. */
const RETENTION_INTERVAL_MS = 86_400_000;

/** A positive number of days from `name`, or null when it is off (unset, 0, or invalid). */
function daysFrom(env: NodeJS.ProcessEnv, name: string): number | null {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The configured capture retention in days, or null when it is off. */
export function retentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  return daysFrom(env, RETENTION_ENV);
}

/** The configured edits retention in days, or null when it is off. */
export function editsRetentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  return daysFrom(env, EDITS_RETENTION_ENV);
}

/** index_recording's sidecars, and a temp file a crash left mid-write. */
const INDEX_FILE = /\.index\.json(\.\d+\.tmp)?$/;

interface PruneResult {
  removed: number;
  /** Paths that could not be read or deleted, with the error code (#593). */
  failed?: string[];
  bytes: number;
  /** With dryRun: what would go, and nothing is deleted (#465). */
  paths?: string[];
}

function noteFailure(result: PruneResult, path: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return;
  (result.failed ??= []).push(`${path}: ${code ?? errorMessage(err)}`);
}

/** Delete files under `dir` older than `cutoff` unless `keep` says otherwise;
 * with `recurse`, also subfolders (except `skip`), removing ones left empty. */
async function pruneDir(
  dir: string,
  cutoff: number,
  result: PruneResult,
  opts: { keep: (path: string, name: string) => boolean | Promise<boolean>; recurse: boolean; skip?: readonly string[]; dryRun?: boolean },
): Promise<void> {
  let names: string[];
  try {
    // A folder that is a link or junction is not followed: its target is
    // not SCREENCAST_HOME's to prune.
    if ((await lstat(dir)).isSymbolicLink()) return;
    names = await readdir(dir);
  } catch (err) {
    // Not created yet is normal; anything else is a folder left unpruned (#593).
    noteFailure(result, dir, err);
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      const st = await lstat(path);
      // Links and junctions are left alone, as is what they point at.
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!opts.recurse || opts.skip?.includes(name)) continue;
        await pruneDir(path, cutoff, result, opts);
        if (!opts.dryRun && (await readdir(path)).length === 0 && st.mtimeMs < cutoff) await rmdir(path);
      } else if (st.mtimeMs < cutoff && !(await opts.keep(path, name))) {
        if (opts.dryRun) (result.paths ??= []).push(path);
        else {
          // keep() awaited: a job may have renamed a fresh file onto this
          // path meanwhile. Delete only the file the age check judged (#630).
          const now = await lstat(path);
          if (now.ino !== st.ino || now.mtimeMs !== st.mtimeMs || now.size !== st.size) continue;
          await unlink(path);
        }
        result.removed++;
        result.bytes += st.size;
      }
    } catch (err) {
      // Gone already is fine; locked or denied is tried again next time, and said (#593).
      noteFailure(result, path, err);
    }
  }
}

/** Delete capture files older than `days` under `root`. Returns what went.
 * Async so a large frames/ folder never blocks the event loop; the server
 * runs it after the transport connects (#294). */
export async function pruneCaptures(days: number, now: number = Date.now(), root: string = homeRoot()): Promise<PruneResult> {
  const cutoff = now - days * 86_400_000;
  const result: PruneResult = { removed: 0, bytes: 0 };
  const never = () => false;
  await pruneDir(join(root, "screenshots"), cutoff, result, { keep: never, recurse: true });
  await pruneDir(join(root, "frames"), cutoff, result, { keep: never, recurse: true });
  await pruneDir(join(root, "recordings"), cutoff, result, {
    keep: (_p, name) => !/\.events\.raw(\.stop)?$/.test(name) && !INDEX_FILE.test(name),
    recurse: false,
  });
  const indexesOnly = (_p: string, name: string) => !INDEX_FILE.test(name);
  await pruneDir(join(root, "edits"), cutoff, result, { keep: indexesOnly, recurse: false });
  await pruneDir(join(root, "edits", "indexes"), cutoff, result, { keep: indexesOnly, recurse: false });
  return result;
}

/** True when `path` exists and was modified at or after `cutoff`. */
async function touchedSince(path: string, cutoff: number): Promise<boolean> {
  try {
    return (await stat(path)).mtimeMs >= cutoff;
  } catch {
    return false;
  }
}

/** The media files an edits/ file belongs to: itself for media, the video a
 * full-name sidecar (`clip.mp4.edit.json`) hangs off, or the videos sharing a
 * stem-keyed sidecar's base name (`clip.srt`, `clip.timeline.json`). */
async function owners(path: string): Promise<string[]> {
  for (const kind of FULL_NAME_KINDS) {
    if (path.endsWith(`.${kind}`)) return [path.slice(0, -kind.length - 1)];
  }
  const stem = /\.(srt|timeline\.json)$/i.exec(path);
  if (!stem) return [path];
  const base = path.slice(0, stem.index);
  const dir = base.replace(/[\\/][^\\/]*$/, "");
  const name = base.slice(dir.length + 1);
  try {
    return (await readdir(dir)).filter((n) => n.startsWith(`${name}.`) && MEDIA_EXT.test(n) && n.slice(name.length + 1).indexOf(".") === -1).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/** An edit is still worked on when the video, its spec or its markers changed
 * since `cutoff`; then all of its files stay, not only the video (#579). */
async function editKept(path: string, cutoff: number): Promise<boolean> {
  for (const media of await owners(path)) {
    if (media !== path && (await touchedSince(media, cutoff))) return true;
    if ((await touchedSince(editSpecPath(media), cutoff)) || (await touchedSince(markersPath(media), cutoff))) return true;
  }
  return false;
}

/** Delete files in edits/ (and its subfolders, such as bug report folders)
 * older than `days` (#413). An output whose `.edit.json` or markers sidecar
 * is newer than that is kept. edits/indexes/ is left to pruneCaptures. */
export async function pruneEdits(days: number, now: number = Date.now(), root: string = homeRoot()): Promise<PruneResult> {
  const cutoff = now - days * 86_400_000;
  const result: PruneResult = { removed: 0, bytes: 0 };
  await pruneDir(join(root, "edits"), cutoff, result, {
    keep: (path) => editKept(path, cutoff),
    recurse: true,
    skip: ["indexes"],
  });
  return result;
}

/** The non-recording outputs delete_recording can clear in bulk (#465). */
export type OutputFolder = "edits" | "frames" | "screenshots";

/**
 * Files in one output folder older than `days`, by the same rules retention
 * uses (an edit whose spec or markers changed since is kept; edits/indexes is
 * left alone). With `dryRun` nothing is deleted and `paths` lists what would
 * go.
 */
export async function cleanOutputFolder(folder: OutputFolder, days: number, opts: { dryRun: boolean; now?: number; root?: string }): Promise<PruneResult> {
  const now = opts.now ?? Date.now();
  const root = opts.root ?? homeRoot();
  const cutoff = now - days * 86_400_000;
  const result: PruneResult = { removed: 0, bytes: 0, ...(opts.dryRun ? { paths: [] } : {}) };
  if (folder === "edits") {
    await pruneDir(join(root, "edits"), cutoff, result, {
      keep: (path) => editKept(path, cutoff),
      recurse: true,
      skip: ["indexes"],
      dryRun: opts.dryRun,
    });
  } else {
    await pruneDir(join(root, folder), cutoff, result, { keep: () => false, recurse: true, dryRun: opts.dryRun });
  }
  return result;
}

interface RetentionOptions {
  env?: NodeJS.ProcessEnv;
  /** SCREENCAST_HOME, resolved when each prune runs. */
  root?: () => string;
  log?: (line: string) => void;
}

/** Run the configured prunes once, logging what went. Never throws. */
async function runRetention(opts: RetentionOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const root = opts.root ?? homeRoot;
  const log = opts.log ?? ((l: string) => void process.stderr.write(`${l}\n`));
  const days = retentionDays(env);
  if (days !== null) {
    try {
      const pruned = await pruneCaptures(days, Date.now(), root());
      if (pruned.removed > 0) log(`Deleted ${pruned.removed} capture file(s) older than ${days} day(s) (${RETENTION_ENV}).`);
      if (pruned.failed?.length) log(`Could not delete ${pruned.failed.length} old capture file(s) (${RETENTION_ENV}): ${pruned.failed.slice(0, 5).join("; ")}.`);
    } catch (err) {
      log(`Retention prune failed: ${errorMessage(err)}`);
    }
  }
  const editDays = editsRetentionDays(env);
  if (editDays !== null) {
    try {
      const pruned = await pruneEdits(editDays, Date.now(), root());
      if (pruned.removed > 0) log(`Deleted ${pruned.removed} edit file(s) older than ${editDays} day(s) (${EDITS_RETENTION_ENV}).`);
      if (pruned.failed?.length) log(`Could not delete ${pruned.failed.length} old edit file(s) (${EDITS_RETENTION_ENV}): ${pruned.failed.slice(0, 5).join("; ")}.`);
    } catch (err) {
      log(`Edits retention prune failed: ${errorMessage(err)}`);
    }
  }
}

/** Prune now, then every RETENTION_INTERVAL_MS while the server runs (#413).
 * The timer is unref'd so it never keeps the process alive. Returns a stop
 * function; nothing is scheduled when both settings are off. */
export function startRetention(opts: RetentionOptions & { intervalMs?: number; afterRun?: () => void } = {}): () => void {
  const env = opts.env ?? process.env;
  if (retentionDays(env) === null && editsRetentionDays(env) === null) return () => {};
  // One prune at a time: a tick that comes while one still runs (a slow disk,
  // a huge folder) is skipped rather than overlapping it. afterRun is called
  // when each prune ends, so a caller can wait for it (#515).
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void runRetention(opts).finally(() => {
      running = false;
      opts.afterRun?.();
    });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? RETENTION_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
