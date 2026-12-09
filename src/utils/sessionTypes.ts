/**
 * A session's status, and which statuses are live. In a module of its own
 * so that orphans.ts and sessions.ts can both use `isLive` without importing
 * each other at run time (#501): sessions.ts imports orphans.ts, which used
 * to import this value back from sessions.ts.
 */

export type SessionStatus = "recording" | "paused" | "stopped" | "failed" | "orphaned";

/** Statuses of a session that has not ended: recording, or paused between
 * segments (#200). */
export function isLive(status: SessionStatus): boolean {
  return status === "recording" || status === "paused";
}
