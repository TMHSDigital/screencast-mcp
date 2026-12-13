/**
 * Boot reconciliation and shutdown for the stdio server (#396). Kept out of
 * the entry module, which runs on import, so tests can drive the ordering
 * with fakes: every function takes its collaborators as an optional deps
 * object that defaults to the real modules.
 */
import { getStore, isShuttingDown, markShuttingDown, startsSettled } from "./context.js";
import { sweepStalePins } from "./utils/windowControl.js";
import { probeDuration, requireFfmpeg } from "./utils/ffmpeg.js";
import { abortEditJobs } from "./utils/jobs.js";
import { shutdownIds, stopAll } from "./utils/lifecycle.js";
import { cleanupReplayDirs } from "./utils/replay.js";
import { errorMessage } from "./utils/errors.js";
import { disarmAll } from "./utils/triggers.js";
import { selfJoinsSettled } from "./utils/recorder.js";
import type { SessionStore } from "./utils/sessions.js";

/** How long shutdown waits for in-flight start_recording calls (#285). */
export const START_SETTLE_MS = 10_000;
/** How long shutdown waits for joins a recording started on its own. */
export const JOIN_SETTLE_MS = 60_000;

export interface ShutdownDeps {
  isShuttingDown: () => boolean;
  markShuttingDown: () => void;
  abortEditJobs: () => Promise<number>;
  startsSettled: (timeoutMs: number) => Promise<boolean>;
  disarmAll: () => void;
  /** Joins of recordings that ended on their own (#636). */
  selfJoinsSettled: (timeoutMs: number) => Promise<boolean>;
  getStore: () => SessionStore;
  stopAll: (store: SessionStore, probe: (path: string) => Promise<number | null>) => Promise<unknown[]>;
  /** ffprobe path, or a throw when ffmpeg is missing (duration stays unknown). */
  ffprobe: () => string;
  probe: (path: string, ffprobe: string) => Promise<number | null>;
  exit: (code: number) => void;
  log: (text: string) => void;
}

const realShutdownDeps: ShutdownDeps = {
  isShuttingDown,
  markShuttingDown,
  abortEditJobs,
  startsSettled,
  disarmAll,
  selfJoinsSettled,
  getStore,
  stopAll,
  ffprobe: () => requireFfmpeg().ffprobe,
  probe: (path, ffprobe) => probeDuration(path, { ffprobe }),
  exit: (code) => process.exit(code),
  log: (text) => process.stderr.write(text),
};

/** Cancel in-flight edits, finalize every active recording, then exit.
 * Idempotent and never throws. */
export async function shutdown(reason: string, exitCode = 0, deps: Partial<ShutdownDeps> = {}): Promise<void> {
  const d: ShutdownDeps = { ...realShutdownDeps, ...deps };
  if (d.isShuttingDown()) return;
  d.markShuttingDown();
  // process.exit would skip runEditJob's cleanup and leave .partial files
  // (#237); cancel edits alongside stopping recordings, then await both.
  const edits = d.abortEditJobs();
  try {
    // A start_recording between consent and registering its session is not
    // in the store yet; let it register so stopAll stops its capture (#285).
    if (!(await d.startsSettled(START_SETTLE_MS))) {
      d.log(`Shutdown (${reason}): a start_recording call did not finish within ${START_SETTLE_MS / 1000}s.\n`);
    }
    // Armed recordings (#336) must not start during or after shutdown.
    d.disarmAll();
    const store = d.getStore();
    if (shutdownIds(store).length > 0) {
      let ffprobe: string | null = null;
      try {
        ffprobe = d.ffprobe();
      } catch {
        /* duration stays unknown */
      }
      const stopped = await d.stopAll(store, (path) =>
        ffprobe ? d.probe(path, ffprobe) : Promise.resolve(null),
      );
      d.log(`Shutdown (${reason}): stopped ${stopped.length} recording(s).\n`);
    }
    // A recording that hit its cap or lost its window after a resume is
    // joining its parts with no stop to wait on it (#636).
    if (!(await d.selfJoinsSettled(JOIN_SETTLE_MS))) {
      d.log(`Shutdown (${reason}): a recording's parts were still being joined after ${JOIN_SETTLE_MS / 1000}s; the next start marks it unjoined.\n`);
    }
  } catch (err) {
    d.log(`Shutdown cleanup failed: ${errorMessage(err)}\n`);
  }
  let cancelled = 0;
  try {
    cancelled = await edits;
  } catch (err) {
    d.log(`Shutdown: cancelling edit jobs failed: ${errorMessage(err)}\n`);
  }
  if (cancelled > 0) d.log(`Shutdown (${reason}): cancelled ${cancelled} edit job(s).\n`);
  d.exit(exitCode);
}

interface ReconcileDeps {
  reapOrphans: (bootIds: Set<string>) => Promise<unknown[]>;
  sweepStalePins: () => Promise<number>;
  liveReplayDirs: () => string[];
  cleanupReplayDirs: (live: string[], bootReplayDirs: Set<string>) => number;
  log: (text: string) => void;
}

const realReconcileDeps: ReconcileDeps = {
  reapOrphans: (bootIds) => getStore().reapOrphansAsync(bootIds),
  sweepStalePins,
  liveReplayDirs: () =>
    getStore()
      .list()
      .flatMap((r) => (r.status === "recording" && r.replay ? [r.replay.dir] : [])),
  cleanupReplayDirs: (live, bootReplayDirs) => cleanupReplayDirs(live, undefined, bootReplayDirs),
  log: (text) => process.stderr.write(text),
};

/**
 * Reconcile sessions a previous crash interrupted and kill ffmpeg children
 * that outlived the last run, so no zombie capture survives; then remove
 * replay buffers (#197) no live recording owns. Runs after connecting: the
 * owner checks of other running instances use PowerShell, which must not hold
 * up the client's initialize (#358). Each step runs even if an earlier one
 * fails.
 */
export async function reconcileBoot(
  bootIds: Set<string> | null,
  bootReplayDirs: Set<string>,
  deps: Partial<ReconcileDeps> = {},
): Promise<void> {
  const d: ReconcileDeps = { ...realReconcileDeps, ...deps };
  if (bootIds && bootIds.size > 0) {
    try {
      const reaped = await d.reapOrphans(bootIds);
      if (reaped.length > 0) d.log(`Reaped ${reaped.length} orphaned recording(s) on startup.\n`);
    } catch (err) {
      d.log(`Orphan reaping skipped: ${errorMessage(err)}\n`);
    }
  }
  // Windows a dead server left pinned on top.
  try {
    const unpinned = await d.sweepStalePins();
    if (unpinned > 0) d.log(`Released ${unpinned} window(s) left on top.\n`);
  } catch (err) {
    d.log(`Pin sweep skipped: ${errorMessage(err)}\n`);
  }
  if (bootReplayDirs.size === 0) return;
  try {
    const removed = d.cleanupReplayDirs(d.liveReplayDirs(), bootReplayDirs);
    if (removed > 0) d.log(`Removed ${removed} leftover replay buffer(s).\n`);
  } catch (err) {
    d.log(`Replay buffer cleanup skipped: ${errorMessage(err)}\n`);
  }
}

/** Process handlers for the stdio server only; the CLI keeps its own exit
 * code and cleanup (#289). */
export function installServerHandlers(deps: Partial<HandlerDeps> = {}): void {
  const d: HandlerDeps = {
    proc: process,
    stdout: process.stdout,
    log: (text) => process.stderr.write(text),
    shutdown: (reason, code) => shutdown(reason, code),
    ...deps,
  };
  // A write to a client that has gone away fails with EPIPE; without a handler
  // that error is uncaught and kills the server mid-cleanup (#229).
  d.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") d.log(`stdout error: ${err.message}\n`);
    void d.shutdown("client pipe closed");
  });

  // A crash must never leave captures running: stop them, then exit (#207).
  d.proc.on("uncaughtException", (err: Error) => {
    d.log(`Uncaught exception: ${err.stack ?? err.message}\n`);
    void d.shutdown("uncaught exception", 1);
  });
  d.proc.on("unhandledRejection", (reason: unknown) => {
    d.log(`Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
  });
  // A client that kills the server: stop the captures first (#76).
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    d.proc.on(sig, () => void d.shutdown(sig));
  }
}

/** What installServerHandlers wires to, injectable for tests (#581). */
export interface HandlerDeps {
  proc: { on(event: string, listener: (...args: never[]) => void): unknown };
  stdout: { on(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown };
  log: (text: string) => void;
  shutdown: (reason: string, code?: number) => Promise<void> | void;
}
