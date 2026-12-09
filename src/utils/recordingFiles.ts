/**
 * Every file a recording can leave next to it (#321), for delete_recording:
 * each full-name sidecar kind in the registry (event logs, markers, perf, app
 * logs, index, edit spec), the stem-keyed ones (timeline spec, webcam file,
 * the logs' names from before #394), the index fallback in edits/indexes,
 * the transcript, pause parts and stop files (#482).
 */
import { basename } from "node:path";
import { allowedOutputDirs, assertLocalPath, homeRoot, isWithin } from "./paths.js";
import { ScreencastError } from "./errors.js";
import { defaultTranscriptPath, fallbackIndexPath } from "./recordingIndex.js";
import { FULL_NAME_KINDS, legacySidecarPath, MEDIA_EXT, partsDir, sidecarPath, stopFilePath, stripExt, webcamOutputPath, type SidecarKind } from "./sidecars.js";

/** The full-name kinds that were stem-keyed before #394, so an older
 * recording may still have them under the stem. (The stem-keyed index from
 * before #255 is left for index_recording, which checks it is this file's.) */
const LOG_KINDS: readonly SidecarKind[] = ["events.jsonl", "events.raw", "markers.json", "logs.jsonl", "perf.jsonl"];

/** A raw event log's helper is stopped through a file beside it. */
const withStop = (paths: string[]) => paths.flatMap((p) => (p.endsWith(".events.raw") ? [p, stopFilePath(p)] : [p]));

/** The sidecar paths of `video` (they may not exist). Those named after the
 * whole file (`demo.mp4.events.jsonl`, markers, logs, perf, the index) are
 * its own. `siblings` are the file names in its folder: when another media
 * file there has the same base name (demo.mp4 and demo.gif), the stem-keyed
 * ones (the webcam file, `<base>.srt`, and the events, markers, logs and perf
 * sidecars under their earlier names, `demo.events.jsonl`) could be the
 * other's, so they are left alone and listed in `shared` (#394). Pure. */
export function recordingSidecars(
  video: string,
  siblings: readonly string[],
  editsDir: string,
): { files: string[]; dirs: string[]; shared: string[] } {
  const transcript = defaultTranscriptPath(video, siblings);
  const own = basename(video).toLowerCase();
  const rival = siblings.some((n) => n.toLowerCase() !== own && MEDIA_EXT.test(n) && stripExt(n).toLowerCase() === stripExt(own));
  const fullName = withStop([...FULL_NAME_KINDS].map((kind) => sidecarPath(video, kind)));
  // The edit and timeline specs describe this file only, so they go with it.
  const stemKeyed = [
    ...withStop(LOG_KINDS.map((kind) => legacySidecarPath(video, kind))),
    webcamOutputPath(video),
    sidecarPath(video, "timeline.json"),
  ].filter((p) => !fullName.includes(p));
  const files = [
    ...fullName,
    ...(rival ? [] : stemKeyed),
    fallbackIndexPath(video, editsDir),
    stopFilePath(video),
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
