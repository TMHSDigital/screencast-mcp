/**
 * Where replay buffers live, and what counts as one: a folder named
 * buf-<stamp> directly under SCREENCAST_HOME/replay. A session record names
 * its buffer folder, and that folder is deleted when the session ends, so a
 * name from anywhere else is never trusted as one.
 */
import { basename, dirname, join, resolve } from "node:path";
import { homeRoot, samePath } from "./paths.js";

/** Replay buffer directories are named like this under replayRoot(). */
export const REPLAY_DIR_NAME = /^buf-[\w-]+$/;

/** Where replay buffers live: SCREENCAST_HOME/replay. */
export function replayRoot(): string {
  return join(homeRoot(), "replay");
}

/** True for a replay buffer folder: buf-<...> directly under replayRoot(). */
export function isReplayDir(dir: unknown): dir is string {
  if (typeof dir !== "string" || dir.trim() === "") return false;
  const full = resolve(dir);
  return samePath(dirname(full), replayRoot()) && REPLAY_DIR_NAME.test(basename(full));
}
