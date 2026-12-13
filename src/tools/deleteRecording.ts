import { z } from "zod";
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorMessage, okResponse, ScreencastError } from "../utils/errors.js";
import { DELETES_FILE, looseOutput } from "../utils/toolSpec.js";
import { getStore } from "../context.js";
import { isLive, type SessionRecord, type SessionStore } from "../utils/sessions.js";
import { samePath } from "../utils/paths.js";
import { assertDeleteAllowed, recordingSidecars } from "../utils/recordingFiles.js";
import { homeRoot, isWithin, subdir } from "../utils/paths.js";
import { CONFIRM_TIMEOUT_MS, confirmCaptureRequired, CONFIRM_CAPTURE_ENV } from "../utils/consent.js";
import { cleanOutputFolder, type OutputFolder } from "../utils/retention.js";
import { derivedFrom, forgetDerived } from "../utils/derived.js";

const INCLUDE = ["recordings", "edits", "frames", "screenshots"] as const;
type Include = (typeof INCLUDE)[number];

const inputSchema = {
  sessionId: z.string().min(1).optional().describe("Session id of the recording to delete."),
  input: z.string().min(1).optional().describe("Or the recording's path."),
  olderThanDays: z.number().min(0).optional().describe("Bulk: only what is older than this."),
  keepLast: z.number().int().min(0).optional().describe("Bulk: keep the newest N recordings."),
  include: z.array(z.enum(INCLUDE)).min(1).optional().describe("Bulk: what to clear (default recordings)."),
  dryRun: z.boolean().optional().describe("Bulk: list what would go (default true)."),
  includeDerived: z.boolean().optional().describe("Also delete what was made from it under SCREENCAST_HOME: edits, transcripts, translations, bug reports (default true)."),
};

/** Size of a file or a folder tree, 0 when it is gone. */
function sizeOf(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return st.size;
    return readdirSync(path).reduce((n, name) => n + sizeOf(resolve(path, name)), 0);
  } catch {
    return 0;
  }
}

/** Ask the user before deleting when the client can ask. A client that cannot
 * is refused only when SCREENCAST_CONFIRM_CAPTURE requires every confirmation;
 * otherwise the tool's destructiveHint lets the client gate the call. */
async function confirmDelete(server: McpServer, message: string, signal: AbortSignal): Promise<boolean> {
  if (!server.server.getClientCapabilities()?.elicitation?.form) {
    if (confirmCaptureRequired()) {
      throw new ScreencastError(
        `Not deleted: ${CONFIRM_CAPTURE_ENV} requires the user to confirm, but this client does not support MCP elicitation.`,
      );
    }
    return false;
  }
  let action: string;
  try {
    ({ action } = await server.server.elicitInput(
      { message, requestedSchema: { type: "object", properties: {} } },
      { signal, timeout: CONFIRM_TIMEOUT_MS },
    ));
  } catch (err) {
    throw new ScreencastError(`Not deleted: the confirmation request failed (${errorMessage(err)}).`);
  }
  if (action !== "accept") throw new ScreencastError(`Not deleted: ${action === "decline" ? "declined" : "cancelled"} by the user.`);
  return true;
}

/** What deleting one recording removes: the video, its sidecars, its .parts
 * folder, and its registry entries. Throws when it may not be deleted. */
interface RecordingPlan {
  video: string;
  sessions: SessionRecord[];
  files: string[];
  dirs: string[];
  /** Report folders made from it: removed only if empty once their files go. */
  emptyDirs: string[];
  keptShared: string[];
  /** What was made from it (#574), with their sidecars: part of files/dirs. */
  derived: string[];
}

function planRecording(store: SessionStore, video: string, includeDerived = true): RecordingPlan {
  assertDeleteAllowed(video);
  const sessions = store.list().filter((r) => samePath(r.outputPath, video));
  const live = sessions.find((r) => isLive(r.status));
  if (live) throw new ScreencastError(`Recording ${live.id} is still ${live.status}; stop it first.`);
  let siblings: string[] = [];
  try {
    siblings = readdirSync(dirname(video));
  } catch {
    /* the folder is gone */
  }
  if (existsSync(video) && !lstatSync(video).isFile()) {
    throw new ScreencastError(`${video} is not a file, so it is not deleted.`, "delete_recording only removes a recording and its sidecars.");
  }
  const side = recordingSidecars(video, siblings, subdir("edits"));
  // Files made from it (#574), each with its own sidecars (an edit's spec and logs).
  const made = includeDerived ? derivedFrom(video) : { files: [], dirs: [] };
  const madeFiles = made.files.flatMap((f) => {
    let near: string[] = [];
    try {
      near = readdirSync(dirname(f));
    } catch {
      /* gone */
    }
    return [f, ...recordingSidecars(f, near, subdir("edits")).files];
  });
  const files = [...new Set([video, ...side.files, ...madeFiles])].filter((p) => existsSync(p) && lstatSync(p).isFile());
  return {
    video,
    sessions,
    files,
    dirs: side.dirs.filter((p) => existsSync(p)),
    emptyDirs: made.dirs.filter((p) => existsSync(p)),
    // Sidecars another file with the same base name may own (#394).
    keptShared: side.shared.filter((p) => existsSync(p)),
    derived: made.files,
  };
}

/** Delete what a plan names; the registry entries go once the video is gone. */
function deleteRecordingPlan(store: SessionStore, plan: RecordingPlan) {
  let bytesFreed = 0;
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const p of [...plan.files, ...plan.dirs]) {
    const size = sizeOf(p);
    try {
      // Only the recording's own .parts folder is removed as a tree.
      rmSync(p, { recursive: plan.dirs.includes(p), force: true });
      deleted.push(p);
      bytesFreed += size;
    } catch (err) {
      failed.push(`${p}: ${errorMessage(err)}`);
    }
  }
  // A report folder goes only when nothing else is left in it.
  for (const dir of plan.emptyDirs) {
    for (const d of [join(dir, "images"), dir]) {
      try {
        if (existsSync(d) && readdirSync(d).length === 0) {
          rmdirSync(d);
          deleted.push(d);
        }
      } catch {
        /* in use or not empty: it stays */
      }
    }
  }
  const removedIds = existsSync(plan.video) ? [] : plan.sessions.map((r) => r.id);
  if (removedIds.length > 0) store.remove(removedIds);
  forgetDerived(deleted);
  return { deleted, bytesFreed, failed, removedIds };
}

const MB = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
/** At most this many paths are listed per group in a result. */
const LIST_LIMIT = 50;

/**
 * Bulk cleanup (#465): finished recordings from the registry (only what this
 * server made) and old files in edits/, frames/ and screenshots/ under
 * SCREENCAST_HOME. A dry run by default; otherwise one confirmation names
 * the totals.
 */
async function bulkCleanup(
  server: McpServer,
  args: { olderThanDays?: number; keepLast?: number; include?: Include[]; dryRun?: boolean },
  signal: AbortSignal,
) {
  const include = new Set<Include>(args.include ?? ["recordings"]);
  const folders = (["edits", "frames", "screenshots"] as const).filter((f) => include.has(f));
  if (folders.length > 0 && args.olderThanDays === undefined) {
    throw new ScreencastError(`Clearing ${folders.join(", ")} needs olderThanDays.`, "Pass olderThanDays: 0 to clear everything in them.");
  }
  if (include.has("recordings") && args.olderThanDays === undefined && args.keepLast === undefined) {
    throw new ScreencastError("A bulk delete of recordings needs olderThanDays and/or keepLast.");
  }
  const dryRun = args.dryRun !== false;
  const store = getStore();
  const cutoff = args.olderThanDays === undefined ? Infinity : Date.now() - args.olderThanDays * 86_400_000;

  // Recordings: finished ones, newest first; keepLast spares the newest.
  const plans: Array<RecordingPlan & { bytes: number }> = [];
  const skipped: string[] = [];
  if (include.has("recordings")) {
    const byVideo = new Map<string, SessionRecord>();
    for (const r of store.list()) {
      if (isLive(r.status)) continue;
      const seen = byVideo.get(r.outputPath.toLowerCase());
      if (!seen || seen.startedAt < r.startedAt) byVideo.set(r.outputPath.toLowerCase(), r);
    }
    const finished = [...byVideo.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
    // keepLast counts recordings that still have their file: a failed or
    // hand-deleted session is no recording to keep (#621).
    const kept = new Set(finished.filter((r) => existsSync(r.outputPath)).slice(0, args.keepLast ?? 0));
    const candidates = finished.filter((r) => !kept.has(r) && Date.parse(r.stoppedAt ?? r.startedAt) < cutoff);
    for (const r of candidates) {
      try {
        // By age only: what was made from it may be newer, and stays.
        const plan = planRecording(store, r.outputPath, false);
        plans.push({ ...plan, bytes: [...plan.files, ...plan.dirs].reduce((n, p) => n + sizeOf(p), 0) });
      } catch (err) {
        skipped.push(`${r.id}: ${errorMessage(err)}`);
      }
    }
  }

  // Folders: files older than the cutoff, by retention's rules.
  const folderPlans: Record<string, { files: number; bytes: number; paths: string[]; seen: Map<string, string> }> = {};
  const identity = (p: string) => {
    const st = lstatSync(p);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  };
  for (const f of folders) {
    const res = await cleanOutputFolder(f as OutputFolder, args.olderThanDays!, { dryRun: true });
    // What could not even be read is named, not left out silently (#593).
    skipped.push(...(res.failed ?? []).map((p) => `${p} (could not be read)`));
    const seen = new Map<string, string>();
    for (const p of res.paths ?? []) {
      try {
        seen.set(p, identity(p));
      } catch {
        /* gone already */
      }
    }
    folderPlans[f] = { files: res.removed, bytes: res.bytes, paths: res.paths ?? [], seen };
  }

  const recordingBytes = plans.reduce((n, p) => n + p.bytes, 0);
  const totalBytes = recordingBytes + Object.values(folderPlans).reduce((n, g) => n + g.bytes, 0);
  const totalFiles = plans.length + Object.values(folderPlans).reduce((n, g) => n + g.files, 0);
  const summary = {
    recordings: { count: plans.length, bytes: recordingBytes, items: plans.slice(0, LIST_LIMIT).map((p) => ({ video: p.video, bytes: p.bytes, sessions: p.sessions.map((s) => s.id) })) },
    ...Object.fromEntries(Object.entries(folderPlans).map(([f, g]) => [f, { files: g.files, bytes: g.bytes, items: g.paths.slice(0, LIST_LIMIT) }])),
    totalBytes,
    ...(skipped.length > 0 ? { skipped } : {}),
  };
  if (dryRun || totalFiles === 0) {
    return okResponse({
      dryRun: true,
      ...summary,
      note: totalFiles === 0 ? "Nothing matches." : `Nothing deleted. Call again with dryRun: false to free ${MB(totalBytes)}.`,
    });
  }

  const parts = [
    ...(plans.length > 0 ? [`${plans.length} recording(s) with their sidecars`] : []),
    ...Object.entries(folderPlans).filter(([, g]) => g.files > 0).map(([f, g]) => `${g.files} file(s) in ${f}`),
  ];
  const asked = await confirmDelete(server, `Delete ${parts.join(", ")} (${MB(totalBytes)})? This cannot be undone.`, signal);

  let bytesFreed = 0;
  let deletedCount = 0;
  const sessionsRemoved: string[] = [];
  const failed: string[] = [];
  for (const plan of plans) {
    const res = deleteRecordingPlan(store, plan);
    bytesFreed += res.bytesFreed;
    deletedCount += res.deleted.length;
    sessionsRemoved.push(...res.removedIds);
    failed.push(...res.failed);
  }
  // Exactly the files the question counted, each only if it is still the
  // same file: what was written or aged while the user was asked stays.
  const folderResults: Record<string, { files: number; bytes: number }> = {};
  for (const f of folders) {
    let files = 0;
    let bytes = 0;
    for (const [p, was] of folderPlans[f]!.seen) {
      try {
        if (identity(p) !== was) {
          skipped.push(`${p}: changed since the question`);
          continue;
        }
        const size = sizeOf(p);
        rmSync(p, { force: true });
        files++;
        bytes += size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") failed.push(`${p}: ${errorMessage(err)}`);
      }
    }
    folderResults[f] = { files, bytes };
    bytesFreed += bytes;
    deletedCount += files;
  }
  return okResponse({
    dryRun: false,
    deletedFiles: deletedCount,
    bytesFreed,
    sessionsRemoved,
    folders: folderResults,
    confirmedByUser: asked,
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(failed.length > 0 ? { failed } : {}),
  });
}

export function register(server: McpServer): void {
  server.registerTool(
    "delete_recording",
    {
      title: "Delete Recording",
      description:
        "Delete a finished recording with its sidecars (event log, webcam, transcript, index, markers, pause parts, specs) " +
        "and registry entries; reports bytes freed. Asks the user first when the client supports it. " +
        "Without sessionId/input: bulk cleanup of old recordings and edits/frames/screenshots, a dry run unless dryRun: false.",
      inputSchema,
      outputSchema: looseOutput({}),
      annotations: DELETES_FILE,
    },
    async (args, extra) => {
      const bulk = args.olderThanDays !== undefined || args.keepLast !== undefined || args.include !== undefined || args.dryRun !== undefined;
      if (!args.sessionId && !args.input) {
        if (!bulk) throw new ScreencastError("Give sessionId or input, or bulk options (olderThanDays, keepLast, include).");
        return await bulkCleanup(server, args, extra.signal);
      }
      if (args.sessionId && args.input) throw new ScreencastError("Give exactly one of sessionId or input.");
      if (bulk) throw new ScreencastError("olderThanDays, keepLast, include and dryRun are for a bulk cleanup, without sessionId or input.");
      const store = getStore();
      let video: string;
      if (args.sessionId) {
        const record = store.get(args.sessionId);
        if (!record) throw new ScreencastError(`No session with id "${args.sessionId}".`);
        video = record.outputPath;
      } else {
        video = resolve(args.input!);
      }
      const plan = planRecording(store, video, args.includeDerived !== false);
      const targets = [...plan.files, ...plan.dirs];
      if (targets.length === 0 && plan.sessions.length === 0) throw new ScreencastError(`Nothing to delete: ${video} does not exist.`);
      const asked = await confirmDelete(
        server,
        `Delete ${video} and ${targets.length - (existsSync(video) ? 1 : 0) - plan.derived.length} sidecar file(s)` +
          (plan.derived.length > 0 ? `, and ${plan.derived.length} file(s) or report(s) made from it (${plan.derived.map((p) => basename(p)).join(", ")})` : "") +
          "? This cannot be undone.",
        extra.signal,
      );
      // Without the user's yes, only a file the server made itself goes:
      // a registered recording, or anything under SCREENCAST_HOME.
      if (!asked && plan.sessions.length === 0 && !isWithin(video, homeRoot())) {
        throw new ScreencastError(
          `Not deleted: ${video} is not a recording this server made, and this client cannot ask you to confirm.`,
          "Pass the recording's sessionId, use a client that supports MCP elicitation, or delete the file yourself.",
        );
      }
      const res = deleteRecordingPlan(store, plan);
      return okResponse({
        outputPath: video,
        deleted: res.deleted,
        bytesFreed: res.bytesFreed,
        sessionsRemoved: res.removedIds,
        ...(plan.derived.length > 0 ? { derived: plan.derived } : {}),
        confirmedByUser: asked,
        ...(plan.keptShared.length > 0 ? { keptShared: plan.keptShared } : {}),
        ...(res.failed.length > 0 ? { failed: res.failed, note: "Some files could not be deleted (in use?); the registry entry was kept if the recording remains." } : {}),
      });
    },
  );
}
