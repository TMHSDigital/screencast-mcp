#!/usr/bin/env node
/**
 * screencast-mcp - a Windows-first MCP server for screen recording, frame
 * sampling ("watching" footage), and minimal ffmpeg edits.
 *
 * Transport: stdio. ffmpeg/ffprobe are external dependencies detected per call.
 * Capture is always explicit (a tool call) and never auto-fires - a recording
 * can contain anything on screen, including secrets. See the README threat
 * model.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { isCliInvocation, runCli } from "./cli.js";
import { getStore, isShuttingDown, markShuttingDown, startsSettled } from "./context.js";
import { sweepStalePins } from "./utils/windowControl.js";
import { probeDuration, requireFfmpeg } from "./utils/ffmpeg.js";
import { abortEditJobs } from "./utils/jobs.js";
import { stopAll } from "./utils/lifecycle.js";
import { createServer } from "./server.js";
import { pruneCaptures, retentionDays, RETENTION_ENV } from "./utils/retention.js";
import { cleanupReplayDirs, replayDirNames } from "./utils/replay.js";
import { errorMessage } from "./utils/errors.js";
import { disarmAll } from "./utils/triggers.js";

/** How long shutdown waits for in-flight start_recording calls (#285). */
const START_SETTLE_MS = 10_000;

async function main(): Promise<void> {
  // Built here, not at module load, so the CLI never constructs it (#289).
  const server = createServer();
  installServerHandlers();

  // What existed at boot, before any call can start a recording: reaping and
  // replay cleanup touch only these, so they can run after connecting (#358).
  let bootIds: Set<string> | null = null;
  try {
    bootIds = getStore().liveIds();
  } catch (err) {
    process.stderr.write(`Orphan reaping skipped: ${errorMessage(err)}\n`);
  }
  const bootReplayDirs = new Set(replayDirNames());
  const transport = new StdioServerTransport();
  await server.connect(transport);
  void reconcileBoot(bootIds, bootReplayDirs);

  // After connecting, in the background: frames/ can hold tens of thousands
  // of files, and walking them must not delay the client's initialize (#294).
  const days = retentionDays();
  if (days !== null) {
    pruneCaptures(days).then(
      (pruned) => {
        if (pruned.removed > 0) {
          process.stderr.write(`Deleted ${pruned.removed} capture file(s) older than ${days} day(s) (${RETENTION_ENV}).\n`);
        }
      },
      (err: unknown) => {
        process.stderr.write(`Retention prune failed: ${errorMessage(err)}\n`);
      },
    );
  }

  // Without this, a client that disconnects mid-recording leaves the server
  // and its ffmpeg child running (the child's pipes keep the event loop
  // alive), so the screen keeps being recorded (#76). stdin EOF is the stdio
  // transport's disconnect signal; signals cover a client that kills us.
  process.stdin.on("end", () => void shutdown("client disconnected"));
  process.stdin.on("close", () => void shutdown("client disconnected"));
  server.server.onclose = () => void shutdown("transport closed");
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
}

/**
 * Reconcile sessions a previous crash interrupted and kill ffmpeg children
 * that outlived the last run, so no zombie capture survives; then remove
 * replay buffers (#197) no live recording owns. Runs after connecting: the
 * owner checks of other running instances use PowerShell, which must not hold
 * up the client's initialize (#358).
 */
async function reconcileBoot(bootIds: Set<string> | null, bootReplayDirs: Set<string>): Promise<void> {
  if (bootIds && bootIds.size > 0) {
    try {
      const reaped = await getStore().reapOrphansAsync(bootIds);
      if (reaped.length > 0) process.stderr.write(`Reaped ${reaped.length} orphaned recording(s) on startup.\n`);
    } catch (err) {
      process.stderr.write(`Orphan reaping skipped: ${errorMessage(err)}\n`);
    }
  }
  // Windows a dead server left pinned on top.
  try {
    const unpinned = await sweepStalePins();
    if (unpinned > 0) process.stderr.write(`Released ${unpinned} window(s) left on top.
`);
  } catch (err) {
    process.stderr.write(`Pin sweep skipped: ${errorMessage(err)}
`);
  }
  if (bootReplayDirs.size === 0) return;
  try {
    const live = getStore()
      .list()
      .flatMap((r) => (r.status === "recording" && r.replay ? [r.replay.dir] : []));
    const removed = cleanupReplayDirs(live, undefined, bootReplayDirs);
    if (removed > 0) process.stderr.write(`Removed ${removed} leftover replay buffer(s).\n`);
  } catch (err) {
    process.stderr.write(`Replay buffer cleanup skipped: ${errorMessage(err)}\n`);
  }
}

/** Process handlers for the stdio server only; the CLI keeps its own exit
 * code and cleanup (#289). */
function installServerHandlers(): void {
  // A write to a client that has gone away fails with EPIPE; without a handler
  // that error is uncaught and kills the server mid-cleanup (#229).
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") process.stderr.write(`stdout error: ${err.message}\n`);
    void shutdown("client pipe closed");
  });

  // A crash must never leave captures running: stop them, then exit (#207).
  process.on("uncaughtException", (err) => {
    process.stderr.write(`Uncaught exception: ${err.stack ?? err.message}\n`);
    void shutdown("uncaught exception", 1);
  });
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(
      `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`,
    );
  });
}

/** Cancel in-flight edits, finalize every active recording, then exit.
 * Idempotent and never throws. */
async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (isShuttingDown()) return;
  markShuttingDown();
  // process.exit would skip runEditJob's cleanup and leave .partial files
  // (#237); cancel edits alongside stopping recordings, then await both.
  const edits = abortEditJobs();
  try {
    // A start_recording between consent and registering its session is not
    // in the store yet; let it register so stopAll stops its capture (#285).
    if (!(await startsSettled(START_SETTLE_MS))) {
      process.stderr.write(`Shutdown (${reason}): a start_recording call did not finish within ${START_SETTLE_MS / 1000}s.\n`);
    }
    // Armed recordings (#336) must not start during or after shutdown.
    disarmAll();
    const store = getStore();
    if (store.activeIds().length > 0) {
      let ffprobe: string | null = null;
      try {
        ffprobe = requireFfmpeg().ffprobe;
      } catch {
        /* duration stays unknown */
      }
      const stopped = await stopAll(store, (path) =>
        ffprobe ? probeDuration(path, { ffprobe }) : Promise.resolve(null),
      );
      process.stderr.write(`Shutdown (${reason}): stopped ${stopped.length} recording(s).\n`);
    }
  } catch (err) {
    process.stderr.write(
      `Shutdown cleanup failed: ${errorMessage(err)}\n`,
    );
  }
  const cancelled = await edits;
  if (cancelled > 0) process.stderr.write(`Shutdown (${reason}): cancelled ${cancelled} edit job(s).\n`);
  process.exit(exitCode);
}

const fatal = (error: unknown): void => {
  process.stderr.write(
    `Fatal error: ${errorMessage(error)}\n`,
  );
  process.exit(1);
};

// `screencast-mcp record -- <cmd>` and friends run the headless CLI (#179);
// no arguments (the way every MCP client starts it) is the stdio server.
const argv = process.argv.slice(2);
if (isCliInvocation(argv)) {
  // Output piped into something that closes early (`| head`) must not crash
  // the CLI before it stops its recording and returns its own exit code.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") process.stderr.write(`stdout error: ${err.message}\n`);
  });
  runCli(argv).then((code) => process.exit(code), fatal);
} else {
  main().catch(fatal);
}
