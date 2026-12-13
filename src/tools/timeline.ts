import { z } from "zod";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, overwriteField, editOutputField, withWorkDir } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { probeMedia, requireFfmpeg, runFfmpeg } from "../utils/ffmpeg.js";
import { jobTimeoutMs, runEditJob, type ToolExtra } from "../utils/jobs.js";
import { encodeTail } from "../utils/encode.js";
import { pipelineStepSchema } from "../utils/pipelineStep.js";
import { isStillPath, layerSchema, MAX_LAYERS, type LayerMedia } from "../utils/layers.js";
import { planSequence, MAX_AUDIO_TRACKS, MAX_CLIPS, type SeqAudio, type SeqClip } from "../utils/sequence.js";
import { exportArgs, exportSchema, firstPassArgs, resolveExportEncoder } from "../utils/export.js";
import { markersPath as markerSidecar, readMarkers, writeMarkers, type Marker } from "../utils/chapters.js";
import { executePipeline } from "../utils/pipelineExec.js";
import { assertArgPaths } from "../utils/argPaths.js";
import { sidecarPath } from "../utils/sidecars.js";
import { STILL_OPS } from "../utils/stepEffects.js";
import { assertReplaceAllowed } from "../utils/paths.js";
import { parseJsonText } from "../utils/jsonText.js";
import { droppedFields, unknownFieldsMessage } from "../utils/unknownFields.js";

const clipSchema = z.object({
  file: z.string().min(1),
  in: z.number().nonnegative().optional(),
  out: z.number().positive().optional(),
  duration: z.number().positive().max(3600).optional().describe("Stills: seconds to show it (default 3)."),
  steps: z.array(z.record(z.string(), z.unknown())).max(30).optional().describe("pipeline steps for this clip, on its own clock after in/out."),
  transition: z
    .object({ type: z.string(), duration: z.number().positive().max(5) })
    .optional()
    .describe("Into this clip from the one before: an xfade name (fade, dissolve, wipeleft, ...) or cut."),
  gain: z.number().min(-60).max(24).optional(),
  mute: z.boolean().optional(),
});

const audioSchema = z.object({
  file: z.string().min(1),
  at: z.number().nonnegative(),
  in: z.number().nonnegative().optional(),
  out: z.number().positive().optional(),
  gain: z.number().min(-60).max(24).optional(),
  duck: z.boolean().optional().describe("Dip under the main audio."),
});

const inputSchema = {
  clips: z.array(clipSchema).min(1).max(MAX_CLIPS).optional().describe("The main track, in order."),
  overlays: z
    .array(z.record(z.string(), z.unknown()))
    .max(MAX_LAYERS)
    .optional()
    .describe("Upper tracks: layers as in the pipeline overlay step (file, x, y, start, end, keyframes, ...), on the timeline's clock."),
  audio: z.array(audioSchema).max(MAX_AUDIO_TRACKS).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().max(120).optional(),
  quality: z.enum(["draft", "standard", "high"]).optional(),
  encode: exportSchema.optional(),
  fromSpec: z.string().min(1).optional().describe("Re-render a .timeline.json; given fields replace its."),
  dryRun: z.boolean().optional(),
  output: editOutputField,
  overwrite: overwriteField,
};

/** What a saved spec may set: the call's fields, less the call-only ones. */
const savedArgsSchema = z
  .object({
    clips: inputSchema.clips,
    overlays: inputSchema.overlays,
    audio: inputSchema.audio,
    width: inputSchema.width,
    height: inputSchema.height,
    fps: inputSchema.fps,
    quality: inputSchema.quality,
    encode: inputSchema.encode,
  })
  .strict();

type Args = {
  [K in keyof typeof inputSchema]?: z.infer<(typeof inputSchema)[K]>;
};

const SPEC_VERSION = 1;
const DEFAULT_STILL_SEC = 3;
const specPath = (output: string) => sidecarPath(output, "timeline.json");

/** Steps that make sense on a still image clip (#438): drawing, framing and
 * look, but nothing that needs motion, sound or a recording's event log
 * (#479: from the step effects table). */
const STILL_STEP_OPS = STILL_OPS;

/** A still image as a silent video of `len` seconds, with even dimensions
 * for libx264. Pure. */
function stillVideoArgs(image: string, len: number, fps: number, output: string): string[] {
  return [
    "-y", "-loop", "1", "-framerate", String(fps), "-t", String(len), "-i", image,
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-an", output,
  ];
}

export function register(server: McpServer): void {
  server.registerTool(
    "timeline",
    {
      title: "Timeline Edit",
      description:
        "Edit several clips as one timeline in one render: a main track of videos and stills (in/out points, per-clip " +
        "pipeline steps, a transition into each), overlay layers on upper tracks, and audio tracks at times (ducked if " +
        "asked). Saves a .timeline.json to re-render with fromSpec.",
      inputSchema,
      outputSchema: looseOutput({ durationSec: z.number(), clips: z.array(z.object({ file: z.string(), start: z.number(), length: z.number() })) }),
      annotations: WRITES_FILE,
    },
    async (raw, extra) => {
      const r = await renderTimeline(raw, extra);
      return okResponse(r);
    },
  );
}

async function renderTimeline(raw: Args, extra: ToolExtra): Promise<Record<string, unknown>> {
  requireFfmpeg();
  const args = mergeSpec(raw);
  const clipsIn = args.clips ?? [];
  if (clipsIn.length === 0) throw new ScreencastError("Give clips (or fromSpec).");
  const dryRun = args.dryRun ?? false;
  const warnings: string[] = [];
  const temps: string[] = [];
  try {
    return await withWorkDir("timeline", async (work) => {
      // Resolve each clip: a still's length, a video's in/out, and any steps
      // rendered first through the pipeline (one extra encode for that clip).
      const clips: SeqClip[] = [];
      const markers: Array<Marker & { clip: number }> = [];
      let first: { width: number; height: number; fps: number } | null = null;
      for (const [k, c] of clipsIn.entries()) {
        if (!existsSync(c.file)) throw new ScreencastError(`clip ${k + 1}: file not found: ${c.file}`);
        let still = isStillPath(c.file);
        let file = c.file;
        let info = await probeMedia(file);
        if (!info.width || !info.height) throw new ScreencastError(`clip ${k + 1}: could not read the size of ${file}.`);
        if (!still && !first) first = { width: info.width, height: info.height, fps: Math.round(info.fps ?? 30) };
        let start = c.in ?? 0;
        let len: number;
        if (still) {
          len = c.duration ?? DEFAULT_STILL_SEC;
        } else {
          const total = info.videoDurationSec ?? info.durationSec;
          if (total === null) throw new ScreencastError(`clip ${k + 1}: could not read the length of ${file}.`);
          const end = Math.min(c.out ?? total, total);
          if (!(end > start)) throw new ScreencastError(`clip ${k + 1}: out must be after in (and in inside the ${total}s video).`);
          len = end - start;
        }
        const source = readMarkers(c.file).filter((m) => m.t >= start && m.t < start + len);
        if (c.steps && c.steps.length > 0) {
          const parsed = z.array(pipelineStepSchema).safeParse(c.steps);
          if (!parsed.success) throw new ScreencastError(`clip ${k + 1}: invalid steps: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
          let input = c.file;
          if (still) {
            // A still with steps becomes a silent video of its length first (#438).
            const odd = parsed.data.filter((s) => !STILL_STEP_OPS.has(s.op)).map((s) => s.op);
            if (odd.length > 0) {
              throw new ScreencastError(
                `clip ${k + 1}: ${[...new Set(odd)].join(", ")} ${odd.length === 1 ? "does" : "do"} not apply to a still image.`,
                `Steps on a still: ${[...STILL_STEP_OPS].join(", ")}.`,
              );
            }
            input = join(work, `still${k}.mp4`);
            await runFfmpeg(stillVideoArgs(c.file, len, args.fps ?? 30, input), jobTimeoutMs(len), { signal: extra.signal });
          }
          const steps = [...(!still && (start > 0 || c.out !== undefined) ? [{ op: "trim" as const, start, end: start + len }] : []), ...parsed.data];
          const part = editOutput(undefined, "timeline-part", ".mp4", {});
          const res = await executePipeline({ input, steps, quality: "high", intermediate: true, output: part, overwrite: true, dryRun, chapters: source.length > 0 }, extra);
          const d = Number(res.value.durationSec);
          if (!(d > 0)) throw new ScreencastError(`clip ${k + 1}: its steps leave no video.`);
          if (dryRun) {
            len = d;
          } else {
            // The rendered part is a video now, not a still.
            still = false;
            // The part and everything the pipeline writes beside it (#531).
            temps.push(part, specPath(part), ...(["edit.json", "markers.json", "events.jsonl", "logs.jsonl", "perf.jsonl", "srt"] as const).map((kind) => sidecarPath(part, kind)));
            file = part;
            info = await probeMedia(file);
            len = info.videoDurationSec ?? info.durationSec ?? d;
            const inPoint = start;
            start = 0;
            // The trim carries the last marker before the in-point to 0, as a
            // chapter that is still running; a clip keeps only its own (#623).
            const own = readMarkers(part);
            const before = inPoint > 0 ? readMarkers(c.file).filter((m) => m.t < inPoint).at(-1) : undefined;
            const opened = source.some((m) => m.t - inPoint < 0.001);
            const carried = before && !opened ? own.findIndex((m) => m.t < 0.001 && m.label === before.label) : -1;
            if (carried >= 0) own.splice(carried, 1);
            markers.push(...own.map((m) => ({ ...m, clip: k })));
          }
          if (Array.isArray(res.value.warnings)) warnings.push(...(res.value.warnings as string[]).map((w) => `clip ${k + 1}: ${w}`));
        } else {
          markers.push(...source.map((m) => ({ ...m, t: m.t - start, clip: k })));
        }
        clips.push({
          file,
          still,
          in: start,
          len,
          hasAudio: info.audioCodec !== null,
          ...(c.gain !== undefined && { gain: c.gain }),
          ...(c.mute && { mute: true }),
          ...(c.transition && { transition: c.transition }),
        });
      }
      const frame = {
        width: args.width ?? first?.width ?? 1920,
        height: args.height ?? first?.height ?? 1080,
        fps: args.fps ?? first?.fps ?? 30,
      };
      if (frame.width % 2 || frame.height % 2) throw new ScreencastError("width and height must be even.");
      // Overlays are checked here, not in the advertised schema (it is the pipeline's).
      const layersParsed = z.array(layerSchema).safeParse(args.overlays ?? []);
      if (!layersParsed.success) throw new ScreencastError(`invalid overlays: ${layersParsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      const overlays = layersParsed.data;
      const media: LayerMedia[] = [];
      for (const [k, l] of overlays.entries()) {
        if (!existsSync(l.file)) throw new ScreencastError(`overlay ${k + 1}: file not found: ${l.file}`);
        const info = await probeMedia(l.file);
        if (!info.width || !info.height) throw new ScreencastError(`overlay ${k + 1}: could not read the size of ${l.file}.`);
        media.push({ width: info.width, height: info.height, still: isStillPath(l.file) });
      }
      const audio: SeqAudio[] = [];
      for (const [k, t] of (args.audio ?? []).entries()) {
        if (!existsSync(t.file)) throw new ScreencastError(`audio ${k + 1}: file not found: ${t.file}`);
        const s = t.in ?? 0;
        if (t.out !== undefined && !(t.out > s)) throw new ScreencastError(`audio ${k + 1}: out must be after in.`);
        audio.push({ file: t.file, at: t.at, in: s, len: t.out !== undefined ? t.out - s : null, ...(t.gain !== undefined && { gain: t.gain }), ...(t.duck && { duck: true }) });
      }
      const seq = planSequence(clips, overlays.length ? { layers: overlays, media } : null, audio, frame);

      // The encode: a quality preset, or the encode option (#428).
      const quality = args.quality ?? "standard";
      let tail: string[];
      let encodeSummary: string | undefined;
      let twoPass = false;
      const ext = args.encode?.container ?? (args.encode?.codec === "prores" ? "mov" : args.encode?.codec === "vp9" ? "webm" : "mp4");
      const output = editOutput(args.output, "timeline", `.${ext}`, { overwrite: args.overwrite, anyContainer: !!args.encode });
      if (args.encode) {
        const pick = await resolveExportEncoder(args.encode);
        if (pick.note) warnings.push(pick.note);
        const ex = exportArgs(args.encode, pick.encoder, quality, seq.durationSec, seq.hasAudio, join(work, "pass"));
        tail = [...ex.video, ...(ex.twoPass ? ["-pass", "2"] : []), ...ex.audio, ...(ex.faststart ? ["-movflags", "+faststart"] : [])];
        encodeSummary = ex.summary;
        twoPass = ex.twoPass;
      } else {
        tail = encodeTail({ quality, audio: seq.hasAudio ? "aac" : "omit", faststart: true });
      }
      const ffArgs = [...seq.args, ...tail, output];
      const clipsOut = clips.map((c, k) => ({ file: clipsIn[k]!.file, start: seq.starts[k]!, length: Math.round(c.len * 1000) / 1000 }));
      const base = {
        durationSec: seq.durationSec,
        width: frame.width,
        height: frame.height,
        fps: frame.fps,
        clips: clipsOut,
        steps: seq.summary,
        ...(encodeSummary && { encode: encodeSummary }),
        ...(warnings.length > 0 && { warnings }),
      };
      if (dryRun) return { dryRun: true, ...base, ffmpegArgs: ffArgs };

      if (twoPass) await runFfmpeg(firstPassArgs(ffArgs, output), jobTimeoutMs(seq.durationSec), { signal: extra.signal });
      await runEditJob(ffArgs, { output, durationSec: seq.durationSec, extra });
      // Markers from every clip, at their place in the result.
      const placed = markers
        .map((m) => ({ t: Math.round((seq.starts[m.clip]! + m.t) * 1000) / 1000, label: m.label }))
        .filter((m) => m.t >= 0 && m.t < seq.durationSec)
        .sort((a, b) => a.t - b.t);
      let markersPath: string | undefined;
      if (placed.length > 0) {
        try {
          assertReplaceAllowed(markerSidecar(output), args.overwrite);
          markersPath = writeMarkers(output, placed);
        } catch {
          /* best effort */
        }
      }
      let spec: string | undefined;
      try {
        const { fromSpec: _f, dryRun: _d, output: _o, overwrite: _w, ...keep } = args;
        spec = specPath(output);
        writeFileSync(spec, JSON.stringify({ version: SPEC_VERSION, tool: "timeline", createdAt: new Date().toISOString(), output, args: keep }, null, 2) + "\n");
      } catch {
        spec = undefined;
      }
      return { outputPath: output, ...base, ...(markersPath && { markersPath }), ...(spec && { timelineSpecPath: spec }) };
    });
  } finally {
    for (const t of temps) rmSync(t, { force: true });
  }
}

/** A saved spec's args under the call's (#417): given fields replace the spec's. */
function mergeSpec(raw: Args): Args {
  if (!raw.fromSpec) return raw;
  let saved: { tool?: string; version?: number; args?: Args };
  try {
    saved = parseJsonText(readFileSync(raw.fromSpec, "utf8")) as typeof saved;
  } catch {
    throw new ScreencastError(`Could not read the timeline spec ${raw.fromSpec}.`);
  }
  if (saved.tool !== "timeline" || !saved.args) throw new ScreencastError(`${raw.fromSpec} is not a timeline spec.`);
  if ((saved.version ?? 0) > SPEC_VERSION) throw new ScreencastError(`${raw.fromSpec} was written by a newer version.`);
  // Values in a spec come from disk, after the call's schema ran: hold them to
  // the same schema. A spec never carries the call-only fields (output,
  // overwrite, dryRun, fromSpec), so it cannot set them either.
  const checked = savedArgsSchema.safeParse(saved.args);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "its args";
    throw new ScreencastError(`${raw.fromSpec} has an invalid ${where}: ${issue?.message ?? "not valid"}.`, "Fix or re-create the spec; its values are checked like a timeline call's.");
  }
  // A field the schema would drop changes the render silently (#556).
  const unknown = droppedFields(saved.args, checked.data);
  if (unknown.length > 0) throw new ScreencastError(unknownFieldsMessage(raw.fromSpec, unknown));
  saved.args = checked.data as Args;
  // Paths in a spec come from disk, after the per-call check: hold them to the same rules.
  assertArgPaths(saved.args);
  const given = Object.fromEntries(Object.entries(raw).filter(([k, v]) => v !== undefined && k !== "fromSpec"));
  return { ...saved.args, ...given };
}
