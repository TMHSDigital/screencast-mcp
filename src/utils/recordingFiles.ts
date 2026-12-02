/**
 * Every file a recording can leave next to it (#321), for delete_recording:
 * the event logs, webcam sidecar, transcript, index (beside the video or in
 * the edits/indexes fallback), markers, pause parts, and a WGC stop file.
 */
import { basename } from "node:path";
import { markersPath } from "./chapters.js";
import { eventPaths } from "./events.js";
import { logsPath } from "./logTail.js";
import { perfPath } from "./perf.js";
import { partsDir, webcamOutputPath } from "./pause.js";
import { allowedOutputDirs, assertLocalPath, homeRoot, isWithin } from "./paths.js";
import { ScreencastError } from "./errors.js";
import { defaultTranscriptPath, fallbackIndexPath, indexSidecarPath } from "./recordingIndex.js";
import { wgcStopFile } from "./wgc.js";
import { stripExt } from "./sidecars.js";

/** Media a folder can hold next to a recording that would share its
 * stem-keyed sidecars (an export, a second container). */
const MEDIA = /\.(mp4|m4v|mkv|mov|webm|avi|wmv|flv|ts|mpg|mpeg|gif|webp)$/i;

/** The sidecar paths of `video` (they may not exist). `siblings` are the
 * file names in its folder: when another media file there has the same base
 * name (demo.mp4 and demo.gif), the stem-keyed sidecars (events, webcam,
 * markers, logs, perf, `<base>.srt`) could be its own, so they are left alone
 * and listed in `shared` (#394). Pure. */
export function recordingSidecars(
  video: string,
  siblings: readonly string[],
  editsDir: string,
): { files: string[]; dirs: string[]; shared: string[] } {
  const events = eventPaths(video);
  const transcript = defaultTranscriptPath(video, siblings);
  const own = basename(video).toLowerCase();
  const rival = siblings.some((n) => n.toLowerCase() !== own && MEDIA.test(n) && stripExt(n).toLowerCase() === stripExt(own));
  const stemKeyed = [events.jsonl, events.raw, `${events.raw}.stop`, webcamOutputPath(video), markersPath(video), logsPath(video), perfPath(video)];
  const files = [
    ...(rival ? [] : stemKeyed),
    indexSidecarPath(video),
    fallbackIndexPath(video, editsDir),
    wgcStopFile(video),
    ...(transcript.path && !transcript.ambiguous ? [transcript.path] : []),
  ];
  const notVideo = (f: string) => basename(f) !== basename(video);
  return {
    files: [...new Set(files)].filter(notVideo),
    dirs: [partsDir(video)],
    shared: rival ? stemKeyed.filter(notVideo) : [],
  };
}

/** File types delete_recording removes: recordings and the edits made from them. */
export const DELETABLE_MEDIA = /\.(mp4|m4v|mkv|mov|webm|avi|gif|webp)$/i;

/** Refuse to delete outside SCREENCAST_HOME and the allowed directories.
 * With none configured, only SCREENCAST_HOME, like replacing a file (#321).
 * The path must sit strictly inside one of them: an allowed folder itself
 * (or anything above it) is never a recording. */
export function assertDeleteAllowed(path: string): void {
  assertLocalPath(path, "Recording");
  if (!DELETABLE_MEDIA.test(path)) {
    throw new ScreencastError(`${path} is not a video or GIF, so it is not deleted.`, "delete_recording only removes recordings and their sidecars.");
  }
  const dirs = [homeRoot(), ...(allowedOutputDirs() ?? [])];
  if (dirs.some((d) => isWithin(path, d) && !isWithin(d, path))) return;
  throw new ScreencastError(
    `Recording ${path} is outside SCREENCAST_HOME and the allowed directories, so it is not deleted. ` +
      "Add its folder to SCREENCAST_ALLOWED_DIRS or the client's workspace roots, or delete it yourself.",
  );
}
