import { z } from "zod";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField, withWorkDir } from "../utils/editTool.js";
import { errorMessage, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia, runFfmpeg } from "../utils/ffmpeg.js";
import { INTERMEDIATE_VIDEO } from "../utils/encode.js";
import { jobTimeoutMs, runEditJob } from "../utils/jobs.js";
import { markersOrChapters, markerTime } from "../utils/chapters.js";
import { resolveTextFont } from "../utils/fonts.js";
import { getStore } from "../context.js";
import { resolveSession } from "../utils/sessionSource.js";
import { assertInputAllowed } from "../utils/paths.js";
import type { SessionRecord } from "../utils/sessions.js";
import {
  buildComposeArgs,
  clockSkips,
  composeDuration,
  COMPOSE_LAYOUTS,
  MAX_COMPOSE_INPUTS,
  MIN_COMPOSE_INPUTS,
  type ComposeSource,
} from "../utils/compose.js";

const inputSchema = {
  inputs: z
    .array(
      z.object({
        path: z.string().min(1).optional(),
        sessionId: z.string().min(1).optional().describe("Or a stopped session's id."),
        label: z.string().min(1).max(80).optional(),
      }),
    )
    .min(MIN_COMPOSE_INPUTS)
    .max(MAX_COMPOSE_INPUTS)
    .describe('Videos (path or sessionId) in reading order, each with an optional label (e.g. "Before").'),
  layout: z.enum(COMPOSE_LAYOUTS).optional().describe("side_by_side (default), stack, or grid."),
  alignMarker: z.string().min(1).optional().describe("Line inputs up on this add_marker label."),
  alignClock: z.boolean().optional().describe("Line recordings up by when each started (sessions recorded at the same time)."),
  endWith: z.enum(["longest", "shortest"]).optional().describe("longest (default; shorter ones hold their last frame) or shortest."),
  audio: z.union([z.number().int().min(0), z.enum(["mix", "none"])]).optional().describe('Input index whose audio to keep (default 0), "mix", or "none".'),
  output: editOutputField,
  overwrite: overwriteField,
};

/** The session that recorded `path`, newest first, if this server knows it. */
function recordedTo(records: SessionRecord[], path: string): SessionRecord | undefined {
  const key = path.toLowerCase();
  return records.filter((r) => r.outputPath.toLowerCase() === key).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

/** Epoch ms of a recording's first frame, for alignClock (#525). A paused
 * recording starts with its first part; its gaps are filled by pauseFill. */
function recordingStart(i: number, record: SessionRecord | undefined): number {
  if (!record) {
    throw new ScreencastError(`Input ${i}: alignClock needs a recording this server made; no session recorded this file.`, "Pass its sessionId, or use alignMarker.");
  }
  const parts = record.segments?.parts ?? [];
  if (parts.length > 1) return parts[0]!.startMs;
  if (record.videoStartMs === undefined) {
    throw new ScreencastError(`Input ${i}: session ${record.id} has no recorded start time.`, "Use alignMarker instead.");
  }
  return record.videoStartMs;
}

/** The paused spans of a recording made in parts (#591): where each pause
 * falls on its video clock and how long the wall clock ran meanwhile. Pure. */
export function pauseGaps(parts: ReadonlyArray<{ startMs: number; durationSec: number }>): Array<{ atSec: number; sec: number }> {
  const out: Array<{ atSec: number; sec: number }> = [];
  let at = 0;
  for (const [k, p] of parts.entries()) {
    at += p.durationSec;
    const next = parts[k + 1];
    if (!next) break;
    const sec = (next.startMs - (p.startMs + p.durationSec * 1000)) / 1000;
    if (sec > 0.001) out.push({ atSec: Math.round(at * 1000) / 1000, sec: Math.round(sec * 1000) / 1000 });
  }
  return out;
}

/** ffmpeg args that hold the last frame (and add silence) through each pause,
 * so a paused recording runs on the wall clock like the others (#591). Pure. */
export function pauseFillArgs(input: string, output: string, gaps: ReadonlyArray<{ atSec: number; sec: number }>, hasAudio: boolean): string[] {
  const cuts = [0, ...gaps.map((g) => g.atSec)];
  const n = cuts.length;
  const steps: string[] = [`[0:v]split=${n}${cuts.map((_, k) => `[vi${k}]`).join("")}`];
  if (hasAudio) steps.push(`[0:a]asplit=${n}${cuts.map((_, k) => `[ai${k}]`).join("")}`);
  const outs: string[] = [];
  for (const [k, from] of cuts.entries()) {
    const to = cuts[k + 1];
    const span = `start=${from}${to !== undefined ? `:end=${to}` : ""}`;
    const hold = gaps[k] ? `,tpad=stop_mode=clone:stop_duration=${gaps[k]!.sec}` : "";
    steps.push(`[vi${k}]trim=${span},setpts=PTS-STARTPTS${hold}[v${k}]`);
    outs.push(`[v${k}]`);
    if (hasAudio) {
      const pad = gaps[k] ? `,apad=pad_dur=${gaps[k]!.sec}` : "";
      steps.push(`[ai${k}]atrim=${span},asetpts=PTS-STARTPTS${pad}[a${k}]`);
      outs.push(`[a${k}]`);
    }
  }
  steps.push(`${outs.join("")}concat=n=${n}:v=1:a=${hasAudio ? 1 : 0}[v]${hasAudio ? "[a]" : ""}`);
  return [
    "-y", "-i", input, "-filter_complex", steps.join(";"),
    "-map", "[v]", ...(hasAudio ? ["-map", "[a]"] : []),
    ...INTERMEDIATE_VIDEO, ...(hasAudio ? ["-c:a", "aac"] : []), output,
  ];
}

export function register(server: McpServer): void {
  server.registerTool(
    "compose",
    {
      title: "Compose Videos",
      description: "Lay 2-9 videos out side by side, stacked, or in a grid (before/after, app and terminal), labelled and in sync.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      return await withWorkDir("compose", async (work) => {
        requireFfmpeg();
        const sources: ComposeSource[] = [];
        // The first input's frame rate sets the result's; read from its one probe (#489).
        let firstFps: number | null = null;
        const warnings: string[] = [];
        if (args.alignMarker && args.alignClock) throw new ScreencastError("Use alignMarker or alignClock, not both.");
        const store = getStore();
        const starts: number[] = [];
        const filled: Array<{ input: number; pauses: Array<{ atSec: number; sec: number }> }> = [];
        for (const [i, inp] of args.inputs.entries()) {
          if ((inp.path === undefined) === (inp.sessionId === undefined)) {
            throw new ScreencastError(`Input ${i}: give exactly one of path or sessionId.`);
          }
          const record = inp.sessionId !== undefined ? await resolveSession(store, inp.sessionId) : undefined;
          const path = record ? record.outputPath : inp.path!;
          // A session's path comes from the registry, not the call: check it as an input.
          if (record) assertInputAllowed(path, `Input ${i}`);
          requireInput(path, `Input ${i}`);
          const made = args.alignClock ? (record ?? recordedTo(store.list(), path)) : undefined;
          if (args.alignClock) starts.push(recordingStart(i, made));
          let info = await probeMedia(path);
          // A paused recording: hold its last frame through each pause first (#591).
          const gaps = args.alignClock ? pauseGaps(made?.segments?.parts ?? []) : [];
          let source = path;
          if (gaps.length > 0) {
            source = join(work, `filled${i}.mp4`);
            await runFfmpeg(pauseFillArgs(path, source, gaps, info.audioCodec !== null), jobTimeoutMs(info.durationSec), { signal: extra.signal });
            info = await probeMedia(source);
            filled.push({ input: i, pauses: gaps.map((g) => ({ atSec: g.atSec, sec: g.sec })) });
          }
          if (!info.width || !info.height || info.durationSec === null) throw new ScreencastError(`Input ${i} has no readable video: ${path}`);
          let skipSec = 0;
          if (args.alignMarker) {
            // Like trim and narrate: embedded chapters too, case and outer
            // spaces ignored (#487).
            const { markers } = await markersOrChapters(path, extra.signal);
            try {
              skipSec = markerTime(markers, args.alignMarker);
            } catch (err) {
              throw new ScreencastError(`Input ${i}: ${errorMessage(err)}`, "Add one with add_marker, or leave alignMarker out.");
            }
          }
          let label: ComposeSource["label"];
          if (inp.label) {
            const font = resolveTextFont(inp.label);
            if (font.warning) warnings.push(font.warning);
            const textFile = join(work, `label${i}.txt`);
            writeFileSync(textFile, inp.label);
            label = { textFile, fontFile: font.fontFile };
          }
          if (i === 0) firstFps = info.fps;
          sources.push({ path: source, width: info.width, height: info.height, durationSec: info.durationSec, hasAudio: info.audioCodec !== null, skipSec, label });
        }
        // Lined up on the marker: each input starts that far before it.
        if (args.alignMarker) {
          const lead = Math.min(...sources.map((s) => s.skipSec));
          for (const s of sources) s.skipSec -= lead;
        }
        // Lined up by clock: each skips what it recorded before the last one started.
        if (args.alignClock) {
          clockSkips(starts).forEach((skip, i) => (sources[i]!.skipSec = skip));
          // An input that ended before the last one started has nothing left to show (#546).
          const done = sources.findIndex((s) => s.skipSec >= s.durationSec);
          if (done !== -1) {
            throw new ScreencastError(
              `The recordings do not overlap: input ${done} ended before input ${starts.indexOf(Math.max(...starts))} started.`,
              "alignClock lines up recordings made at the same time; use alignMarker or leave it out.",
            );
          }
        }
        const endWith = args.endWith ?? "longest";
        const audio = args.audio ?? (sources[0]!.hasAudio ? 0 : "none");
        const fps = firstFps ?? 30;
        const output = editOutput(args.output, "compose", ".mp4", { overwrite: args.overwrite });
        const ffArgs = buildComposeArgs(sources, output, { layout: args.layout ?? "side_by_side", endWith, audio, fps: Math.min(60, Math.round(fps)) });
        const durationSec = composeDuration(sources, endWith);
        await runEditJob(ffArgs, { output, durationSec, extra });
        return okResponse({
          outputPath: output,
          durationSec: Number(durationSec.toFixed(2)),
          layout: args.layout ?? "side_by_side",
          ...(args.alignMarker ? { alignedOn: args.alignMarker, skipSec: sources.map((s) => Number(s.skipSec.toFixed(3))) } : {}),
          ...(args.alignClock ? { alignedOn: "clock", skipSec: sources.map((s) => Number(s.skipSec.toFixed(3))) } : {}),
          // Where a paused input held its last frame to keep time (#591).
          ...(filled.length ? { filledPauses: filled } : {}),
          ...(warnings.length ? { warnings } : {}),
        });
      });
    },
  );
}
