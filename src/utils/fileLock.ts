/**
 * The cross-process lockfile that guards the session registry's
 * read-merge-write (#55, #235), plus a rename that retries Windows sharing
 * errors. Split out of sessions.ts (#360).
 */
import { readFileSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, ScreencastError } from "./errors.js";
import { isAlive } from "./processes.js";

/** A lock whose holder pid is dead is taken over at once. One whose pid still
 * looks alive is taken over only past this age, since pids are recycled; a
 * read-merge-write takes milliseconds, so no live holder gets near it. */
export const LOCK_STALE_MS = 30_000;
/** How long a write waits for the lock while it keeps changing hands (several
 * instances queueing) before failing with an error. It never writes without
 * the lock: that is how records were lost (#235). */
export const LOCK_WAIT_MS = 15_000;
/** How long the same lock may sit unchanged before a write gives up (#409). A
 * live holder releases within milliseconds; one that does not (a crashed
 * instance whose pid was recycled) would otherwise block the whole server,
 * since the wait is synchronous, until LOCK_STALE_MS. A failed persist()
 * keeps its changes pending for the next write. */
export const LOCK_STUCK_MS = 2_000;

/** True when a registry lock can be taken over: it is older than
 * LOCK_STALE_MS, or it names a holder pid that is no longer alive. A lock with
 * no readable pid (just created, not yet written) is judged by age alone.
 * Pure so the rule is unit-tested. */
export function isLockStale(
  holder: { pid?: number; at?: number } | null,
  now: number,
  holderAlive: boolean,
): boolean {
  if (!holder || typeof holder.at !== "number") return true;
  if (now - holder.at > LOCK_STALE_MS) return true;
  return typeof holder.pid === "number" && !holderAlive;
}

/** Synchronous sleep for the lock retry loop (persist() is synchronous). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How long a finished edit or join waits for a rename over a held file. */
export const MEDIA_RENAME_WAIT_MS = 10_000;

/** renameSync, retried briefly on Windows sharing errors. A rename over a file
 * that another process (an unlocked reader, antivirus, the search indexer)
 * momentarily holds open fails with EPERM/EBUSY rather than waiting. A new
 * media file is often scanned for longer, so finished edits wait more (#458). */
export function renameWithRetry(from: string, to: string, waitMs = 1_000): void {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || Date.now() >= deadline) throw err;
      sleepSync(15);
    }
  }
}

/** renameWithRetry for async callers: waits between tries without blocking
 * the event loop, so a held output does not freeze the server for the 10 s a
 * finished edit or join may wait (#580). */
export async function renameWithRetryAsync(from: string, to: string, waitMs = 1_000): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || Date.now() >= deadline) throw err;
      await delay(15);
    }
  }
}

/** Take over a stale lock: delete it only if it still holds `raw`, the content
 * judged stale. Two waiters can judge the same lock stale, and the holder it
 * names may release it and a new one take it meanwhile, so the check and the
 * delete run under a second O_EXCL file (`<lock>.break`) that only one waiter
 * holds. The live lock is never moved: moving it aside and back let a third
 * process take the lock in between, so two writers held it and a record was
 * lost (#513). Returns true only when the stale lock is gone; false means
 * wait (released, taken over, or another waiter is breaking it). */
export function breakStaleLock(lock: string, raw: string): boolean {
  const guard = `${lock}.break`;
  try {
    closeSync(openSync(guard, "wx"));
  } catch {
    // Another waiter is breaking it. A guard left by one that died between
    // these few calls is cleared once it is as old as a stale lock.
    try {
      if (Date.now() - statSync(guard).mtimeMs > LOCK_STALE_MS) unlinkSync(guard);
    } catch {
      /* gone meanwhile */
    }
    return false;
  }
  try {
    if (readFileSync(lock, "utf8") !== raw) return false;
    unlinkSync(lock);
    return true;
  } catch {
    return false; // released meanwhile; the caller retries the create
  } finally {
    try {
      unlinkSync(guard);
    } catch {
      /* best effort */
    }
  }
}

/** Run `fn` holding an exclusive lockfile next to the registry (#55), so two
 * server instances cannot interleave a read-merge-write. The lock is an
 * O_EXCL-created file holding the owner's pid, a timestamp, and a nonce; a
 * stale lock (dead owner, or older than LOCK_STALE_MS) is taken over. A busy
 * lock is waited on with backoff for up to `waitMs`, or LOCK_STUCK_MS while it
 * stays unchanged, then the call fails: it never runs `fn` unlocked (#235). */
export function withRegistryLock<T>(registry: string, fn: () => T, waitMs = LOCK_WAIT_MS): T {
  const lock = `${registry}.lock`;
  const deadline = Date.now() + waitMs;
  let holderPid: number | undefined;
  let stuck = null as { raw: string; since: number } | null;
  let mine: string;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      mine = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: Math.random().toString(36).slice(2) });
      try {
        writeFileSync(fd, mine);
      } catch (writeErr) {
        // A failed write (a full disk) would leave an empty lock that blocks
        // every registry write until it ages out (#409): take it back.
        try {
          closeSync(fd);
        } catch {
          /* best effort */
        }
        try {
          unlinkSync(lock);
        } catch {
          /* best effort */
        }
        throw writeErr;
      }
      closeSync(fd);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // On Windows a lock that its holder just deleted, while another process
      // still had it open, lingers as "delete pending": creating it again fails
      // with EPERM/EACCES/EBUSY, not EEXIST. That means busy, so wait.
      const busy = code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!busy) {
        throw new ScreencastError(`Could not lock the session registry (${lock}): ${errorMessage(err)}`);
      }
      if (code === "EEXIST") {
        let seen: { raw: string; holder: { pid?: number; at?: number } | null } | null;
        try {
          const raw = readFileSync(lock, "utf8");
          let holder: { pid?: number; at?: number } | null;
          try {
            holder = JSON.parse(raw);
          } catch {
            // Half-written: judge it by the file's age instead.
            holder = { at: statSync(lock).mtimeMs };
          }
          seen = { raw, holder };
        } catch {
          seen = null; // the holder just released it (or is mid-release): wait
        }
        if (seen) {
          holderPid = seen.holder?.pid;
          if (
            isLockStale(seen.holder, Date.now(), isAlive(seen.holder?.pid ?? null)) &&
            breakStaleLock(lock, seen.raw)
          ) {            continue;
          }
          // A lock that changes hands is a queue; one that sits unchanged is
          // stuck (#409).
          if (stuck?.raw !== seen.raw) stuck = { raw: seen.raw, since: Date.now() };
        }
      }
      const now = Date.now();
      const stuckFor = stuck ? now - stuck.since : 0;
      if (now >= deadline || stuckFor >= LOCK_STUCK_MS) {
        const why = now >= deadline ? `could not take ${lock} within ${waitMs / 1000} s` : `${lock} has not been released for ${LOCK_STUCK_MS / 1000} s`;
        throw new ScreencastError(
          `The session registry is busy: ${why}` +
            `${holderPid !== undefined ? ` (held by process ${holderPid})` : ""}. Nothing was written.`,
          "Another screencast-mcp server is writing to the same registry. Retry; if no other server is running, delete the .lock file.",
        );
      }
      // Exponential backoff with jitter, capped so a waiter still notices the
      // release promptly when several instances queue up. Each wait blocks the
      // event loop (persist() is synchronous), so it stays well under 0.1 s.
      sleepSync(Math.min(50, 2 ** Math.min(attempt, 6)) * (0.5 + Math.random()));
    }
  }
  try {
    return fn();
  } finally {
    // Release only our own lock: if this holder stalled past LOCK_STALE_MS and
    // was taken over, the file is now someone else's (#185).
    try {
      if (readFileSync(lock, "utf8") === mine) unlinkSync(lock);
    } catch {
      /* already removed */
    }
  }
}
