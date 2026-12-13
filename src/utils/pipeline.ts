/**
 * pipeline (#125): run a chain of edits as ONE ffmpeg process instead of one
 * re-encode (and one intermediate file) per tool call.
 *
 * Each step contributes filter-graph steps over the current video label, built
 * by the same helpers as the standalone tools, so a pipeline step behaves like
 * its tool. Frame size, fps, and duration are tracked through the chain so each
 * step is validated against the frame it actually receives, and times inside a
 * step (callout from/to, redact start/end, zoom keyframes) are on the timeline
 * as it is at that step (after an earlier trim or speed change).
 *
 * A leading trim becomes an input seek, the cheapest form. export_preset and
 * export_gif can only be the last step: export_preset sets the encoder; an
 * export_gif tail renders the chain to a temporary high-quality mp4 first and
 * then runs the size-budget ladder, so it is two stages. All of this is pure.
 *
 * Polish steps (#244) need passes over the media first: cut_idle uses idle
 * stretches scanned on the source and moved onto its timeline; zoom
 * follow:"clicks" moves logged clicks through earlier timing changes, crops and
 * scales; audio (loudness, noise floor) and burn_subtitles (a transcript, or a
 * file re-timed off the source's clock) come back as `pending` probes that hear
 * the audio as it reaches the step, and the caller re-plans with the results.
 * cut_idle adds a "cut" timeOp, so markers, keystroke badges, clicks and cues
 * after it land on the cut timeline.
 */
import { ScreencastError } from "./errors.js";
import { validateColor } from "./validate.js";
import { atempoChain, cropFilter, scaleFilter, scaledSize, trimSpan } from "./media.js";
import { redactSteps } from "./redact.js";
import { calloutSteps, type CalloutAssets } from "./callout.js";
import { ASPECT_DIMS, exportPresetParts, musicMixSteps, reframeFilter, titleCardParts } from "./produce.js";
import { keyframesToViews, planClickZoom, ringFilters, zoomGraph, DEFAULT_RING_COLOR, DEFAULT_TRANSITION_SEC, MAX_RINGS, type ClickPoint } from "./zoom.js";
import { type Quality } from "./targets.js";
import { encodeTail, DEFAULT_AUDIO_RATE, DROP_CHAPTERS, INTERMEDIATE_VIDEO } from "./encode.js";
import { movesContent } from "./stepEffects.js";
import type { AnimExportOptions } from "./animExport.js";
import type { TimeOp } from "./chapters.js";
import { backdropSteps } from "./backdrop.js";
import { groupBadges, keystrokeSteps, retimeBadges, type Badge, type KeystrokeAssets } from "./keystrokes.js";
import { checkSpeedRanges, cutFilters, cutsFor, mergeIntervals, rangesSavedSec, speedRangeFilters, DEFAULT_IDLE_FACTOR, DEFAULT_KEEP_SEC, DEFAULT_MIN_IDLE_SEC } from "./idle.js";
import { denoiseFilter, loudnessTarget, loudnormFilter, type LoudnessMeasurement } from "./audio.js";
import { subtitlesFilter, type Cue } from "./captions.js";
import { mapSpans, mapTime, retimeCues, type Span } from "./timeline.js";
import { cursorSteps, transformCursor, type CursorPlan } from "./cursor.js";
import type { PipelineStep, PipelineStepInput } from "./pipelineStep.js";
import { fadeParts, fpsFilter, freezeParts, reverseParts, MAX_FREEZE_SEC } from "./effects.js";
import { placementWarnings, type Placement } from "./narrate.js";
import { stepEffect } from "./stepEffects.js";
import { colorParts } from "./color.js";
import { mixFilters, mixInParts } from "./mix.js";
import { buildWordAss, isWordStyle } from "./wordCaptions.js";
import { layerSize, layerSteps, type Layer, type LayerMedia } from "./layers.js";
import { avoidKeyframes } from "./avoid.js";
import { buildTextAss } from "./textScene.js";
import { exportArgs, type ExportSpec, type ResolvedExport } from "./export.js";
import { enhanceParts, transformParts, trfOption, type StabilizeMethod } from "./transform.js";
import { r3 } from "./num.js";

/** What a cursor step needs (#170): the cursor planned from the event log on
 * the source's clock and pixels (moved here through earlier timing changes,
 * crops and scales), the sprite, and where its sendcmd script will be. */
export interface CursorStepAssets {
  plan: CursorPlan;
  sprite: string;
  commandsFile: string;
}

/** What a keystroke_overlay step needs: the badges planned from the event log
 * on the source's clock (retimed here through earlier trims and speed
 * changes), the font, and a text file per label. */
export interface KeystrokeStepAssets extends KeystrokeAssets {
  badges: Badge[];
}

export const MAX_PIPELINE_STEPS = 30;

/** What may follow a title_card step (#367). */
const CARD_TAIL = new Set<PipelineStep["op"]>(["title_card", "music", "export_preset", "export_gif"]);

type MusicBed = { input: number; step: Extract<PipelineStep, { op: "music" }>; durationSec: number; at: number };

/** Steps are typed from their zod schema (#368). */
export type { PipelineStep, PipelineStepInput };

export interface SourceInfo {
  width: number;
  height: number;
  fps: number;
  durationSec: number | null;
  hasAudio: boolean;
}

/** Data a step needs that only a pass over the media can give (#244): the
 * noise floor or loudness of the audio as it reaches an `audio` step, a
 * transcript of it, or a subtitle file moved onto that step's timeline. `seek`
 * and `audio` rebuild that audio (input seek, filters so far); `ops` are the
 * timing changes before the step. */
export interface PipelinePending {
  step: number;
  kind: "noisefloor" | "loudness" | "transcribe" | "subtitles";
  seek: string[];
  audio: string[];
  ops: TimeOp[];
}

/** Probe results for an `audio` step. */
export interface AudioMeasurements {
  floorDb?: number | null;
  loudness?: LoudnessMeasurement;
  /** The audio measured silent: nothing to normalize. */
  silent?: boolean;
}

interface PipelineOptions {
  /** An FFMETADATA file whose chapters the output gets (#174). */
  chaptersFile?: string;
  keystrokes?: Record<number, KeystrokeStepAssets>;
  cursor?: Record<number, CursorStepAssets>;
  /** Idle stretches (frozen, and silent when scanned with audio) on the source's clock, for cut_idle. */
  idle?: Span[];
  /** Logged clicks on the source's clock and pixels, per zoom step that follows them. */
  clicks?: Record<number, ClickPoint[]>;
  audio?: Record<number, AudioMeasurements>;
  /** A subtitle file already on the step's timeline, per burn_subtitles step ("" = no cues: skip). */
  subtitles?: Record<number, string>;
  /** Where libass finds the bundled fonts. */
  fontsDir?: string;
  /** The text file and font per title_card step (#367). */
  titles?: Record<number, { textFile: string; fontFile: string; assFile?: string; qrFile?: string }>;
  /** Codec, rate control and container for the result (#428), with the
   * encoder already chosen and, for two passes, the stats file. */
  export?: { spec: ExportSpec; encoder: string; passlog?: string };
  /** A quick look (#430): at most 480 px tall and 15 fps, draft quality,
   * optionally only part of the result. */
  preview?: { range?: { start: number; end: number } };
  /** The result is a throwaway the next stage reads once (a timeline part):
   * encode it fast and near-lossless (#498). */
  intermediate?: boolean;
  /** Where each text step's .ass goes (#423). */
  texts?: Record<number, string>;
  /** Text steps with their own font: its family and a fonts folder (#439). */
  textFonts?: Record<number, { family: string; dir: string }>;
  /** Each overlay step's layer sizes (#422), probed from the files. */
  layers?: Record<number, LayerMedia[]>;
  /** Word-style captions (#424): the step's cues and where its .ass goes. */
  words?: Record<number, { cues: Cue[]; assPath: string }>;
  /** Each narrate step's spoken lines (#524): source-clock start, text, its
   * WAV and spoken length, synthesized before planning. */
  narration?: Record<number, NarrationAssets>;
  /** Where each vidstab stabilize step's motion file goes (#432); without
   * one the plan names a placeholder, which placeTrf fills in. */
  trf?: Record<number, string>;
}

/** A narrate step's lines, spoken to WAVs before planning (#524). */
export interface NarrationAssets {
  lines: Array<{ t: number; text: string; file: string; durationSec: number }>;
  voice: string;
  /** Lengths are estimates (a dry run speaks nothing). */
  estimated?: boolean;
}

/** A stabilize step (#432): which stabilizer it uses and, for vidstab, the
 * detect pass to run before the main command. `trf` is the motion file as
 * both commands name it (a placeholder until placeTrf). */
export interface StabilizePass {
  step: number;
  method: StabilizeMethod;
  trf?: string;
  args?: string[];
}

export interface PipelinePlan {
  /** The fused ffmpeg command. For an export_gif tail it writes `output` as a
   * temporary mp4 that the animation stage then reads. */
  args: string[];
  width: number;
  height: number;
  fps: number;
  durationSec: number | null;
  /** Set when the last step is export_gif. */
  gif?: AnimExportOptions;
  /** One line per step: what it became. */
  summary: string[];
  /** The trims, speed changes and cuts, in order, to re-time markers (#174). */
  timeOps: TimeOp[];
  /** Source pixels -> output pixels, or null once a zoom, reframe or backdrop
   * moved the content; for the re-timed event log (#352). */
  geometry: { sx: number; sy: number; ox: number; oy: number } | null;
  /** Probes still to run, in step order; until then the plan uses stand-ins. */
  pending: PipelinePending[];
  /** Files the command reads that the plan made the content of (cursor sendcmd
   * scripts, .ass text, a title card's QR PNG): the caller writes them before
   * running it. */
  files: Array<{ path: string; content: string | Uint8Array }>;
  /** The export settings that applied (#428); with twoPass, run
   * firstPassArgs(args, output) first. */
  export?: ResolvedExport;
  /** Where edits begin or change, on the result's clock (#430). */
  marks: Array<{ t: number; label: string }>;
  /** Stabilize steps in order (#432); run each one's `args` before `args`. */
  stabilize: StabilizePass[];
  /** What a step found while planning that the caller should hear (#524). */
  warnings: string[];
}

/** Where a title card's QR PNG goes: next to its text file, real or a dry run's placeholder. */
const qrFileBeside = (textFile: string) => (/\.txt>?$/.test(textFile) ? textFile.replace(/\.txt(>?)$/, "_qr.png$1") : `${textFile}.qr.png`);

const trfPlaceholder = (step: number) => `<stabilize ${step + 1}.trf>`;

/** Put real motion-file paths into a plan whose vidstab steps still name
 * placeholders (#432): `pathFor(step)` is where that step's .trf goes; it is
 * escaped for the filter graph here. Pure. */
export function placeTrf(plan: PipelinePlan, pathFor: (step: number) => string): PipelinePlan {
  const swaps = plan.stabilize.filter((s) => s.trf === trfPlaceholder(s.step)).map((s) => [s.trf!, trfOption(pathFor(s.step))] as const);
  if (swaps.length === 0) return plan;
  const fix = (a: string) => swaps.reduce((t, [from, to]) => t.split(from).join(to), a);
  return {
    ...plan,
    args: plan.args.map(fix),
    stabilize: plan.stabilize.map((s) => ({ ...s, ...(s.trf && { trf: fix(s.trf) }), ...(s.args && { args: s.args.map(fix) }) })),
  };
}

/** A probe's ffmpeg args (an audio measurement or transcript built by its own
 * helper) made to hear the audio as it reaches the pending step: the input
 * seek goes before -i and the earlier audio filters before its -af. Pure. */
export function probeArgs(args: string[], p: Pick<PipelinePending, "seek" | "audio">): string[] {
  const out = [...args];
  const af = out.indexOf("-af");
  if (af !== -1 && p.audio.length > 0) out[af + 1] = `${p.audio.join(",")},${out[af + 1]}`;
  out.splice(out.indexOf("-i"), 0, ...p.seek);
  return out;
}

/** A transcript made at a burn_subtitles step is on that step's timeline;
 * the .srt beside the result must be on the output's (#256). Move the cues
 * through the timing changes after the step: `opsBefore` is how many of the
 * plan's timeOps came before it (its pending probe's `ops.length`). Pure. */
export function sidecarCues(cues: readonly Cue[], timeOps: readonly TimeOp[], opsBefore: number): Cue[] {
  const later = timeOps.slice(opsBefore);
  return later.length > 0 ? retimeCues(cues, later) : [...cues];
}

/** A preview's frame rate cap (#430). */
const PREVIEW_FPS = 15;

/** True when a step that comes before a trim lets that trim become an input
 * seek (#476): it changes only the picture's space, the same way on every
 * frame, and leaves the clock, the audio and any measurement alone. A step
 * with times (a timed redact, a callout), one that measures or retimes, or a
 * colour grade that adapts over frames keeps the trim a filter. Pure. */
function seekSafeBeforeTrim(s: PipelineStep): boolean {
  switch (s.op) {
    case "crop":
    case "scale":
    case "reframe":
    case "transform":
      return true;
    case "color":
      return !s.auto;
    case "redact":
      return s.regions.every((r) => r.start === undefined && r.end === undefined && r.track === undefined);
    default:
      return false;
  }
}

/** The plan as it is built, step by step (#478): the frame, the clock, the
 * filtergraph and its inputs, and what the steps record for later. One
 * object instead of two dozen variables the steps closed over. */
interface PlanState {
  W: number;
  H: number;
  fps: number;
  dur: number | null;
  inputArgs: string[];
  extraInputs: string[];
  nextInput: number;
  graph: string[];
  audio: string[];
  // Where the `audio` filters start: the source's track, or a title card's
  // concat once one has closed the chain (#367).
  audioIn: string;
  // Whether there is audio to work on at this point: the source's, or
  // silence an audio step laid files over (#456).
  hasAudio: boolean;
  audioReencode: boolean;
  // A music step (#367): its input, options, the length it is laid over, and
  // how many audio filters came before it (the rest run on the mix).
  music: MusicBed | null;
  cur: string;
  encode: string[] | null;
  gif: AnimExportOptions | undefined;
  summary: string[];
  timeOps: TimeOp[];
  pending: PipelinePending[];
  files: PipelinePlan["files"];
  stabilize: StabilizePass[];
  // An audio step that mixed in other files (#426): a later probe cannot
  // rebuild that audio, which needs those inputs.
  mixedInAt: number;
  // Moments where an edit begins or changes, on the clock at their step;
  // moved onto the result's clock at the end (#430).
  rawMarks: Array<{ t: number; label: string; ops: number }>;
  // Source pixels -> current pixels (x * sx + ox), while only crops and scales
  // have changed the frame; null once a zoom, reframe or backdrop has.
  geo: { sx: number; sy: number; ox: number; oy: number } | null;
  warnings: string[];
}

/** Plan the fused command. `assets[i]` holds the files callout step i needs. */
export function planPipeline(
  input: string,
  output: string,
  steps: PipelineStep[],
  src: SourceInfo,
  assets: Record<number, CalloutAssets> = {},
  quality: Quality = "standard",
  opts: PipelineOptions = {},
): PipelinePlan {
  if (steps.length === 0) throw new ScreencastError("Give at least one step.");
  if (steps.length > MAX_PIPELINE_STEPS) throw new ScreencastError(`At most ${MAX_PIPELINE_STEPS} steps.`);
  steps.forEach((s, i) => {
    if ((s.op === "export_preset" || s.op === "export_gif") && i !== steps.length - 1) {
      throw new ScreencastError(`${s.op} must be the last step (it is step ${i + 1} of ${steps.length}).`);
    }
  });
  // A zoom moves the content within the frame over time, so a fixed redact
  // box after it would slide off the secret (#204); stabilizing does too.
  const zoomAt = steps.findIndex((s) => s.op === "zoom" || (s.op === "enhance" && s.stabilize));
  const lateRedact = zoomAt === -1 ? -1 : steps.findIndex((s, i) => i > zoomAt && s.op === "redact");
  if (lateRedact !== -1) {
    throw new ScreencastError(
      `step ${lateRedact + 1}: redact comes after ${steps[zoomAt]!.op === "zoom" ? "zoom" : "stabilize"} (step ${zoomAt + 1}), which moves the content under a fixed box. ` +
        "Put redact before zoom, in the source's coordinates.",
    );
  }
  const redacts = steps.some((s) => s.op === "redact");
  if (steps.filter((s) => s.op === "cut_idle").length > 1) throw new ScreencastError("Use at most one cut_idle step.");
  // Everything the steps read and change as the plan is built (#478).
  const state: PlanState = {
    W: src.width,
    H: src.height,
    fps: src.fps,
    dur: src.durationSec,
    inputArgs: [],
    extraInputs: [],
    nextInput: 1,
    graph: [],
    audio: [],
    audioIn: "[0:a]",
    hasAudio: src.hasAudio,
    audioReencode: false,
    music: null,
    cur: "[0:v]",
    encode: null,
    gif: undefined,
    summary: [],
    timeOps: [],
    pending: [],
    files: [],
    stabilize: [],
    mixedInAt: 0,
    rawMarks: [],
    geo: { sx: 1, sy: 1, ox: 0, oy: 0 },
    warnings: [],
  };
  const mark = (t: number, label: string) => state.rawMarks.push({ t, label, ops: state.timeOps.length });

  // The trim tool's rule (#360), against the video's length at this step.
  const trimRange = (s: { start: number; end?: number; duration?: number }, at: number) => {
    try {
      return trimSpan(s, state.dur);
    } catch (err) {
      if (err instanceof ScreencastError) throw new ScreencastError(`step ${at}: ${err.message}`);
      throw err;
    }
  };

  if (opts.preview && state.fps > PREVIEW_FPS) {
    // A preview keeps at most PREVIEW_FPS frames, so drop the rest before any
    // step filters them (#477); every step then plans at that rate.
    state.graph.push(`[0:v]fps=${PREVIEW_FPS}[pin]`);
    state.cur = "[pin]";
    state.fps = PREVIEW_FPS;
  }

  steps.forEach((s, i) => {
    const at = i + 1;
    const tag = `p${i}`;
    const out = `[${tag}]`;
    const chain = (filter: string) => {
      state.graph.push(`${state.cur}${filter}${out}`);
      state.cur = out;
    };
    const pend = (kind: PipelinePending["kind"]) => {
      if (state.mixedInAt) {
        throw new ScreencastError(`step ${at}: measures the audio, so it must come before the audio add/replace in step ${state.mixedInAt}.`);
      }
      state.pending.push({ step: i, kind, seek: [...state.inputArgs], audio: [...state.audio], ops: [...state.timeOps] });
    };
    const ctx: StepCtx = { assets, at, chain, i, input, mark, opts, out, pend, src, steps, tag, trimRange };
    // The table is keyed by op, so the step matches its planner's type.
    (PLANNERS[s.op] as (s: PipelineStep, state: PlanState, ctx: StepCtx) => void)(s, state, ctx);
  });

  const range = opts.preview?.range;
  if (range && !(range.end > range.start)) throw new ScreencastError("previewRange end must be after start.");
  // A preview range becomes an input seek when no step reads the clock or
  // earlier frames (only space-changing steps, after at most a leading
  // trim), so ffmpeg decodes just the range (#477). Otherwise it stays an
  // output option below, decoding from 0 so every edit's timing holds.
  let rangeSeek = false;
  if (range && steps.every((s, i) => seekSafeBeforeTrim(s) || (i === 0 && s.op === "trim"))) {
    const base = state.inputArgs.length > 0 ? Number(state.inputArgs[1]) : 0;
    const avail = state.inputArgs.length > 0 ? Number(state.inputArgs[3]) : Infinity;
    if (range.start < avail) {
      state.inputArgs.splice(0, state.inputArgs.length, "-ss", String(r3(base + range.start)), "-t", String(r3(Math.min(avail, range.end) - range.start)));
      rangeSeek = true;
    }
  }

  const args = ["-y", ...state.inputArgs, "-i", input, ...state.extraInputs];
  // Chapters come from their own input, after every other one (#174).
  const chaptersInput = opts.chaptersFile ? args.filter((a) => a === "-i").length : -1;
  if (opts.chaptersFile) args.push("-f", "ffmetadata", "-i", opts.chaptersFile);
  // Audio filters run even when no step touched the picture (an audio-only pipeline).
  const bed = state.music;
  const hasAudioOut = state.hasAudio || bed !== null;
  const audioGraph = hasAudioOut && (state.audio.length > 0 || bed !== null);
  if (bed) {
    const before = state.audio.slice(0, bed.at);
    const after = state.audio.slice(bed.at);
    let base: string | null = null;
    if (state.hasAudio && before.length > 0) {
      state.graph.push(`${state.audioIn}${before.join(",")}[mbase]`);
      base = "[mbase]";
    } else if (state.hasAudio) base = state.audioIn;
    const { op: _op, music: _file, ...mopts } = bed.step;
    const out = after.length > 0 ? "[mmix]" : "[aout]";
    state.graph.push(...musicMixSteps(`[${bed.input}:a]`, base, bed.durationSec, { ...mopts, endTrim: true }, out, "m"));
    if (after.length > 0) state.graph.push(`[mmix]${after.join(",")}[aout]`);
  } else if (audioGraph) state.graph.push(`${state.audioIn}${state.audio.join(",")}[aout]`);
  if (opts.preview) {
    // Small and quick (#430): at most 480 px tall and 15 fps.
    const pfps = Math.min(state.fps, PREVIEW_FPS);
    state.graph.push(`${state.cur}scale=-2:'min(480,ih)',fps=${r3(pfps)}[pview]`);
    state.cur = "[pview]";
    if (state.H > 480) {
      state.W = Math.round((state.W * 480) / state.H / 2) * 2;
      state.H = 480;
    }
    state.fps = pfps;
  }
  if (state.graph.length > 0) args.push("-filter_complex", state.graph.join(";"));
  args.push("-map", state.cur === "[0:v]" ? "0:v" : state.cur);
  if (hasAudioOut) args.push("-map", audioGraph ? "[aout]" : state.audioIn === "[0:a]" ? "0:a" : state.audioIn);
  const finalEncode = state.encode;
  let exported: ResolvedExport | undefined;
  if (opts.export) {
    if (finalEncode || state.gif) throw new ScreencastError("encode does not combine with export_preset or export_gif, which set their own encoding.");
    exported = exportArgs(opts.export.spec, opts.export.encoder, quality, state.dur === null ? null : r3(state.dur), hasAudioOut, opts.export.passlog);
    args.push(...exported.video, ...(exported.twoPass ? ["-pass", "2"] : []), ...exported.audio, ...(exported.faststart ? ["-movflags", "+faststart"] : []));
  } else if (finalEncode) {
    args.push(...finalEncode);
  } else {
    // An export_gif tail and a timeline part are read once and deleted, so
    // they get the fast near-lossless intermediate encode (#498); a
    // redaction gets "high", like redact_region, so its edges stay crisp (#204).
    const audio = !hasAudioOut ? "omit" : state.audioReencode ? "aac" : "copy";
    const video = opts.preview ? { quality: "draft" as const } : state.gif || opts.intermediate ? { video: INTERMEDIATE_VIDEO } : { quality: redacts ? ("high" as const) : quality };
    args.push(...encodeTail({ ...video, audio: opts.preview && hasAudioOut ? "aac" : audio, faststart: true }));
  }
  if (range && !rangeSeek) {
    // Output-side: decode from the start (so every edit's timing holds) but write only the range.
    args.push("-ss", String(range.start), "-to", String(range.end));
  }
  const marks = state.rawMarks
    .flatMap((m) => {
      const t = mapTime(m.t, state.timeOps.slice(m.ops));
      return t !== null && t >= 0 && (state.dur === null || t <= state.dur) ? [{ t: r3(t), label: m.label }] : [];
    })
    .sort((a, b) => a.t - b.t);
  if (chaptersInput !== -1) args.push("-map_chapters", String(chaptersInput));
  // No re-timed chapters to mux and the clock changed: the source's own
  // chapters would be copied at their old times (#453).
  else if (state.timeOps.length > 0) args.push(...DROP_CHAPTERS);
  args.push(output);
  return { args, width: state.W, height: state.H, fps: state.fps, durationSec: state.dur === null ? null : r3(state.dur), gif: state.gif, summary: state.summary, timeOps: state.timeOps, geometry: state.geo, pending: state.pending, files: state.files, marks, stabilize: state.stabilize, warnings: state.warnings, ...(exported && { export: exported }) };
}

/** What a step's planner reads besides the step and the plan state (#478):
 * the call's inputs and the per-step helpers. */
interface StepCtx {
  assets: Record<number, CalloutAssets>;
  at: number;
  chain: (filter: string) => void;
  i: number;
  input: string;
  mark: (t: number, label: string) => number;
  opts: PipelineOptions;
  out: string;
  pend: (kind: PipelinePending["kind"]) => void;
  src: SourceInfo;
  steps: PipelineStep[];
  tag: string;
  trimRange: (s: { start: number; end?: number; duration?: number; }, at: number) => { start: number; end: number; };
}

/** The bookkeeping of a step that changes the clock (#478): its video and
 * audio filters go on, the audio is re-encoded, the length becomes
 * `newDur(length)` when it is known, and `timeOp` (if any) tells later steps
 * and the sidecars how times moved. Forgetting one of these gave a silently
 * wrong render or sidecar timing, so the six timing planners share it. */
function retime(
  state: PlanState,
  chain: (filter: string) => void,
  parts: { video: string; audio: string },
  timeOp: TimeOp | null,
  newDur: (dur: number) => number,
): void {
  chain(parts.video);
  state.audio.push(parts.audio);
  state.audioReencode = true;
  if (state.dur !== null) state.dur = newDur(state.dur);
  if (timeOp) state.timeOps.push(timeOp);
}

/** Extra ffmpeg inputs for later steps to read (#478). The next input index
 * moves by the number of `-i` in `args`, counted here: callers used to pass
 * their own count, in four different ways (a helper's return value,
 * `args.length / 2`, the layer count, a literal 1). */
function addInputs(state: PlanState, args: readonly string[]): void {
  state.extraInputs.push(...args);
  state.nextInput += args.filter((a) => a === "-i").length;
}

/** A step built as its own filter-graph branch: its graph lines, any inputs
 * they read, and the label later steps continue from. */
function addBranch(state: PlanState, part: { steps: readonly string[]; out: string; inputs?: readonly string[] }): void {
  state.graph.push(...part.steps);
  if (part.inputs) addInputs(state, part.inputs);
  state.cur = part.out;
}

/** One planner per op (#478). The mapped type makes a new op a compile
 * error until it has a planner here. */
const PLANNERS: { [K in PipelineStep["op"]]: (s: Extract<PipelineStep, { op: K }>, state: PlanState, ctx: StepCtx) => void } = {
  trim: planTrim,
  crop: planCrop,
  scale: planScale,
  speed: planSpeed,
  fps: planFps,
  redact: planRedact,
  callout: planCallout,
  reframe: planReframe,
  zoom: planZoom,
  cut: planCut,
  cut_idle: planCutIdle,
  audio: planAudio,
  burn_subtitles: planBurnSubtitles,
  backdrop: planBackdrop,
  keystroke_overlay: planKeystrokeOverlay,
  cursor: planCursor,
  color: planColor,
  overlay: planOverlay,
  text: planText,
  transform: planTransform,
  enhance: planEnhance,
  fade: planFade,
  freeze: planFreeze,
  narrate: planNarrate,
  reverse: planReverse,
  title_card: planTitleCard,
  music: planMusic,
  export_preset: planExportPreset,
  export_gif: planExportGif,
};

/** Every pipeline op, from the planner table (#478). */
export const PIPELINE_OPS = Object.keys(PLANNERS) as Array<PipelineStep["op"]>;

function planTrim(s: Extract<PipelineStep, { op: "trim" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, i, steps, trimRange } = ctx;
  const { start, end } = trimRange(s, at);
  // An input seek decodes only the kept range. It is also right for a
  // later trim when every step before it only changes the picture's
  // space, the same on every frame (#476); otherwise the trim filter
  // keeps the earlier steps' timing, at the cost of decoding from 0.
  const before = steps.slice(0, i);
  if (before.every(seekSafeBeforeTrim)) {
    state.inputArgs.push("-ss", String(start), "-t", String(r3(end - start)));
    state.summary.push(`trim ${start}-${r3(end)}s: input seek`);
  } else {
    chain(`trim=start=${start}:end=${r3(end)},setpts=PTS-STARTPTS`);
    state.audio.push(`atrim=start=${start}:end=${r3(end)},asetpts=PTS-STARTPTS`);
    const why = before.find((b) => !seekSafeBeforeTrim(b))!.op;
    state.summary.push(`trim ${start}-${r3(end)}s: trim filter (after ${why}, so the video is decoded from 0; trim first to seek)`);
  }
  state.audioReencode = true;
  state.dur = end - start;
  state.timeOps.push({ op: "trim", start, end });
}

function planCrop(s: Extract<PipelineStep, { op: "crop" }>, state: PlanState, ctx: StepCtx): void {
  const { chain } = ctx;
  chain(cropFilter(s, { width: state.W, height: state.H }));
  if (state.geo) state.geo = { ...state.geo, ox: state.geo.ox - s.x, oy: state.geo.oy - s.y };
  state.W = s.width;
  state.H = s.height;
  state.summary.push(`crop to ${state.W}x${state.H}`);
}

function planScale(s: Extract<PipelineStep, { op: "scale" }>, state: PlanState, ctx: StepCtx): void {
  const { chain } = ctx;
  const f = scaleFilter(s);
  const [w0, h0] = [state.W, state.H];
  ({ width: state.W, height: state.H } = scaledSize(state.W, state.H, s));
  if (state.geo) state.geo = { sx: (state.geo.sx * state.W) / w0, sy: (state.geo.sy * state.H) / h0, ox: (state.geo.ox * state.W) / w0, oy: (state.geo.oy * state.H) / h0 };
  chain(f);
  state.summary.push(`scale to ${state.W}x${state.H}`);
}

function planSpeed(s: Extract<PipelineStep, { op: "speed" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain } = ctx;
  if ((s.factor === undefined) === (s.segments === undefined)) throw new ScreencastError(`step ${at}: speed takes factor or segments.`);
  if (s.segments) {
    // Ranged fast-forward (#320), on this step's clock.
    const ranges = checkSpeedRanges(s.segments, state.dur);
    const saved = rangesSavedSec(ranges);
    retime(state, chain, speedRangeFilters(ranges, state.fps), { op: "cut", spans: ranges }, (d) => d - saved);
    state.summary.push(`speed up ${ranges.length} range(s), ${r3(saved)}s saved`);
    return;
  }
  const factor = s.factor!;
  if (!Number.isFinite(factor) || factor <= 0) throw new ScreencastError(`step ${at}: speed factor must be positive.`);
  if (s.interpolate && factor >= 1) throw new ScreencastError(`step ${at}: interpolate is for slow motion (factor below 1).`);
  // Slow motion fills the stretched gaps with blended or synthesized frames
  // (#421), over the new length.
  const newDur = state.dur === null ? null : state.dur / factor;
  // A frame-rate step either way: without one the encoder pads the end by two frames (#626).
  const rate = s.interpolate ? `,${fpsFilter(state.fps, s.interpolate, newDur)}` : state.fps ? `,fps=${state.fps}` : "";
  const video = `setpts=PTS/${factor}${rate}`;
  retime(state, chain, { video, audio: atempoChain(factor) }, { op: "speed", factor }, (d) => d / factor);
  state.summary.push(`speed x${factor}${s.interpolate ? `, ${s.interpolate} interpolated` : ""}`);
}

function planFps(s: Extract<PipelineStep, { op: "fps" }>, state: PlanState, ctx: StepCtx): void {
  const { chain } = ctx;
  const method = s.method ?? "drop";
  chain(fpsFilter(s.fps, method, state.dur));
  state.fps = s.fps;
  state.summary.push(`fps ${s.fps} (${method})`);
}

function planRedact(s: Extract<PipelineStep, { op: "redact" }>, state: PlanState, ctx: StepCtx): void {
  const { tag } = ctx;
  addBranch(state, redactSteps(s.regions, s, { width: state.W, height: state.H }, state.cur, tag));
  state.summary.push(`redact ${s.regions.length} region(s), ${s.style ?? "box"}`);
}

function planCallout(s: Extract<PipelineStep, { op: "callout" }>, state: PlanState, ctx: StepCtx): void {
  const { assets, at, i, mark, tag } = ctx;
  const a = assets[i];
  if (!a) throw new ScreencastError(`Internal: missing callout assets for step ${at}.`);
  for (const it of s.items) mark(it.from ?? 0, `step ${at} callout`);
  const c = calloutSteps(s.items, a, state.cur, state.nextInput, tag);
  addBranch(state, { steps: c.steps, out: c.out, inputs: c.extraInputs });
  state.summary.push(`callout ${s.items.length} item(s)`);
}

function planReframe(s: Extract<PipelineStep, { op: "reframe" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain } = ctx;
  const dim = ASPECT_DIMS[s.aspect];
  if (!dim) throw new ScreencastError(`step ${at}: unknown aspect "${s.aspect}".`);
  chain(`${reframeFilter(dim.w, dim.h, s.fit ?? "pad")},format=yuv420p`);
  state.geo = null;
  state.W = dim.w;
  state.H = dim.h;
  state.summary.push(`reframe to ${s.aspect} (${s.fit ?? "pad"})`);
}

function planZoom(s: Extract<PipelineStep, { op: "zoom" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, mark, opts, out, tag } = ctx;
  const transition = s.transitionSec ?? DEFAULT_TRANSITION_SEC;
  let kfs = s.keyframes;
  let from = "";
  if (s.follow === "clicks" && kfs) throw new ScreencastError(`step ${at}: zoom takes keyframes or follow, not both.`);
  const ringColor = s.highlightClicks ? validateColor(s.highlightColor ?? DEFAULT_RING_COLOR, "highlightColor") : null;
  // The logged clicks, to follow and to ring.
  let clicks: ClickPoint[] = [];
  if (s.follow === "clicks" || s.highlightClicks) {
    if (!state.geo) {
      throw new ScreencastError(
        `step ${at}: zoom ${s.follow === "clicks" ? 'follow "clicks"' : "highlightClicks"} must come before reframe, backdrop, transform, stabilize or another zoom; the logged click positions no longer match the frame.`,
      );
    }
    const g = state.geo;
    const logged = opts.clicks?.[i];
    if (!logged) throw new ScreencastError(`Internal: missing clicks for step ${at}.`);
    // Clicks are on the source's clock and pixels; move them onto this step's.
    clicks = logged.flatMap((c) => {
      const t = mapTime(c.t, state.timeOps);
      const x = c.x * g.sx + g.ox;
      const y = c.y * g.sy + g.oy;
      return t !== null && x >= 0 && x < state.W && y >= 0 && y < state.H ? [{ t, x, y }] : [];
    });
  }
  if (s.follow === "clicks") {
    kfs = planClickZoom(clicks, state.W, state.H, { holdSec: s.holdSec, maxZoom: s.maxZoom, transition });
    from = ` from ${clicks.length} click(s)`;
  } else if (!kfs || kfs.length === 0) {
    throw new ScreencastError(`step ${at}: zoom needs keyframes, or follow: "clicks".`);
  }
  if (kfs.length === 0) {
    state.summary.push("zoom: no clicks in this part of the video; skipped");
    return;
  }
  let ringed = "";
  if (ringColor && clicks.length > 0) {
    if (clicks.length > MAX_RINGS) {
      throw new ScreencastError(`step ${at}: ${clicks.length} clicks is more than ${MAX_RINGS} rings; trim the video or the event log first.`);
    }
    // Rings go on before the zoom, in this step's pixels, so they move with it.
    const out = `[${tag}rings]`;
    state.graph.push(...ringFilters(clicks, state.W, state.H, state.fps, ringColor, { in: state.cur, out, tag }));
    state.cur = out;
    ringed = `, ${clicks.length} click ring(s)`;
  }
  for (const k of kfs) mark(k.t, `step ${at} zoom`);
  // Only the zoomed spans are rescaled; the rest passes through (#475).
  state.graph.push(...zoomGraph(keyframesToViews(kfs, state.W, state.H), { width: state.W, height: state.H, fps: state.fps }, transition, { in: state.cur, out, tag }));
  state.cur = out;
  state.geo = null;
  state.summary.push(`zoom ${kfs.length} keyframe(s)${from}${ringed}`);
}

function planCut(s: Extract<PipelineStep, { op: "cut" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, mark } = ctx;
  for (const r of s.ranges) {
    if (r.end <= r.start) throw new ScreencastError(`step ${at}: a cut range ends (${r.end}) before it starts (${r.start}).`);
  }
  const cuts = mergeIntervals(s.ranges, state.dur);
  if (cuts.length === 0) throw new ScreencastError(`step ${at}: every cut range is past the end of the video (${state.dur}s).`);
  const removed = cuts.reduce((sum, c) => sum + (c.end - c.start), 0);
  if (state.dur !== null && removed >= state.dur - 0.05) throw new ScreencastError(`step ${at}: the cuts remove the whole video.`);
  const f = cutFilters(cuts);
  for (const c of cuts) mark(c.end, `step ${at} cut join`);
  retime(state, chain, f, { op: "cut", spans: cuts }, (d) => d - removed);
  state.summary.push(`cut ${cuts.length} range(s), ${r3(removed)}s removed`);
}

function planCutIdle(s: Extract<PipelineStep, { op: "cut_idle" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, mark, opts } = ctx;
  if (!opts.idle) throw new ScreencastError(`Internal: missing idle scan for step ${at}.`);
  const cuts = cutsFor(mapSpans(opts.idle, state.timeOps), s.minIdleSec ?? DEFAULT_MIN_IDLE_SEC, s.keepSec ?? DEFAULT_KEEP_SEC);
  if (cuts.length === 0) {
    state.summary.push("cut_idle: no idle stretches here; nothing cut");
    return;
  }
  if (s.action === "speed") {
    // Fast-forward the idle stretches instead of cutting them (#320).
    const factor = s.factor ?? DEFAULT_IDLE_FACTOR;
    const ranges = cuts.map((c) => ({ ...c, factor }));
    const saved = rangesSavedSec(ranges);
    retime(state, chain, speedRangeFilters(ranges, state.fps), { op: "cut", spans: ranges }, (d) => d - saved);
    state.summary.push(`cut_idle ${cuts.length} stretch(es) sped up x${factor}, ${r3(saved)}s saved`);
    return;
  }
  const f = cutFilters(cuts);
  for (const c of cuts) mark(c.end, `step ${at} cut join`);
  const removed = cuts.reduce((sum, c) => sum + (c.end - c.start), 0);
  retime(state, chain, f, { op: "cut", spans: cuts }, (d) => d - removed);
  state.summary.push(`cut_idle ${cuts.length} stretch(es), ${r3(removed)}s removed`);
}

function planAudio(s: Extract<PipelineStep, { op: "audio" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, opts, pend, src, tag } = ctx;
  const { op: _op, normalize: _n, denoise: _d, add: _a, replace: _r, ...mo } = s;
  const mixing = s.add !== undefined || s.replace !== undefined;
  if (s.normalize === undefined && s.denoise === undefined && !mixing && Object.values(mo).every((v) => v === undefined)) {
    throw new ScreencastError(`step ${at}: audio needs at least one option (normalize, denoise, enhance, volume, mute, add, ...).`);
  }
  const did: string[] = [];
  let overSilence = false;
  if (!state.hasAudio) {
    // Nothing to shape, but files can still be laid in: over silence of
    // the video's length, as a title card gets (#456).
    if (!mixing || state.dur === null) {
      state.summary.push("audio: the input has no audio; skipped");
      return;
    }
    state.graph.push(`anullsrc=channel_layout=stereo:sample_rate=${DEFAULT_AUDIO_RATE},atrim=duration=${r3(state.dur)}[${tag}q]`);
    state.audioIn = `[${tag}q]`;
    // Earlier steps' audio filters had nothing to act on.
    state.audio.length = 0;
    state.hasAudio = true;
    overSilence = true;
  }
  // The options below shape or measure the source's own audio.
  if (!src.hasAudio) {
    const skipped = Object.entries({ normalize: s.normalize, denoise: s.denoise, ...mo }).flatMap(([k, v]) => (v === undefined ? [] : [k]));
    if (skipped.length > 0) did.push(`${skipped.join(", ")} skipped (no audio in the input)`);
    s = { op: "audio", add: s.add, replace: s.replace };
  }
  const m = opts.audio?.[i];
  // Channels and sync first, so everything after hears the fixed audio.
  const fixes = mixFilters({ channels: s.channels, offset: s.offset }, state.dur);
  state.audio.push(...fixes.filters);
  did.push(...fixes.did);
  if (s.denoise !== undefined) {
    if (m?.floorDb === undefined) pend("noisefloor");
    state.audio.push(denoiseFilter(s.denoise, m?.floorDb ?? null));
    did.push(`denoise ${s.denoise}`);
  }
  const shaped = mixFilters({ enhance: s.enhance, mute: s.mute, volume: s.volume }, state.dur);
  state.audio.push(...shaped.filters);
  did.push(...shaped.did);
  if (s.normalize !== undefined && m?.silent) did.push("silent, not normalized");
  else if (s.normalize !== undefined) {
    const t = loudnessTarget(s.normalize);
    if (!m?.loudness) pend("loudness");
    // loudnorm works at 192 kHz internally; set the rate back.
    state.audio.push(loudnormFilter(t, m?.loudness), `aresample=${DEFAULT_AUDIO_RATE}`);
    did.push(`normalize to ${t.i} LUFS${m?.loudness ? ` (measured ${m.loudness.input_i})` : ""}`);
  }
  // Files mixed in go last: the probes above cannot open extra inputs.
  const mixIn = mixInParts(s, state.nextInput, state.dur, tag);
  if (mixIn) {
    state.audio.push(mixIn.fragment);
    addInputs(state, mixIn.inputs);
    did.push(...mixIn.did);
    state.mixedInAt = at;
  }
  if (overSilence) did.push("over silence (the input has no audio)");
  state.audioReencode = true;
  state.summary.push(`audio: ${did.join(", ")}`);
}

function planBurnSubtitles(s: Extract<PipelineStep, { op: "burn_subtitles" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, i, opts, pend, src } = ctx;
  if (!s.subtitles === !s.transcribe) throw new ScreencastError(`step ${at}: burn_subtitles takes subtitles (a path) or transcribe: true.`);
  if (s.transcribe && !src.hasAudio) throw new ScreencastError(`step ${at}: transcribe needs audio, and the input has none.`);
  const file = opts.subtitles?.[i];
  if (file === "") {
    state.summary.push("burn_subtitles: no cues in this part of the video; skipped");
    return;
  }
  if (file === undefined) pend(s.transcribe ? "transcribe" : "subtitles");
  const ass = !!s.subtitles && /\.(ass|ssa)$/i.test(s.subtitles);
  const style = s.style ?? (ass ? null : "clean");
  const from = s.transcribe ? "from a transcript" : "from a file";
  if (isWordStyle(style)) {
    // The .ass is written from the cues at this step's frame size (#424).
    const w = opts.words?.[i];
    if (w) state.files.push({ path: w.assPath, content: buildWordAss(w.cues, state.W, state.H, style, s).ass });
    chain(subtitlesFilter(w?.assPath ?? "<words.ass>", opts.fontsDir ?? "<fonts>", null));
    state.summary.push(`burn_subtitles ${from}, ${style} word-by-word`);
    return;
  }
  chain(subtitlesFilter(file ?? "<subtitles.srt>", opts.fontsDir ?? "<fonts>", style));
  state.summary.push(`burn_subtitles ${from}, ${style ?? "file"} style`);
}

function planBackdrop(s: Extract<PipelineStep, { op: "backdrop" }>, state: PlanState, ctx: StepCtx): void {
  const { tag } = ctx;
  const { op: _op, ...bo } = s;
  const b = backdropSteps(bo, { width: state.W, height: state.H }, state.cur, state.nextInput, tag);
  state.geo = null;
  addBranch(state, { steps: b.steps, out: b.out, inputs: b.extraInputs });
  state.W = b.layout.canvasW;
  state.H = b.layout.canvasH;
  state.summary.push(`backdrop to ${state.W}x${state.H}`);
}

function planKeystrokeOverlay(s: Extract<PipelineStep, { op: "keystroke_overlay" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, opts, tag } = ctx;
  const k = opts.keystrokes?.[i];
  if (!k) throw new ScreencastError(`Internal: missing keystroke badges for step ${at}.`);
  // Badges are on the source's clock; move them past earlier trims and speed changes.
  const badges = retimeBadges(k.badges, state.timeOps);
  if (badges.length === 0) {
    state.summary.push("keystroke_overlay: no badges in this part of the video");
    return;
  }
  addBranch(state, keystrokeSteps(groupBadges(badges), k, s, { height: state.H }, state.cur, tag));
  state.summary.push(`keystroke_overlay ${badges.length} badge(s)`);
}

function planCursor(s: Extract<PipelineStep, { op: "cursor" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, opts, tag } = ctx;
  // Like zoom follow:"clicks": logged positions only match the frame
  // until a zoom, reframe or backdrop moves the content. Before a zoom,
  // the zoom then moves the drawn cursor with everything else.
  if (!state.geo) {
    throw new ScreencastError(
      `step ${at}: cursor must come before zoom, reframe, backdrop, transform or stabilize; the logged positions no longer match the frame after them.`,
    );
  }
  const c = opts.cursor?.[i];
  if (!c) throw new ScreencastError(`Internal: missing cursor plan for step ${at}.`);
  const moved = transformCursor(c.plan, state.timeOps, state.geo);
  if (moved.path.length === 0 || moved.visible.length === 0) {
    state.summary.push("cursor: no cursor movement in this part of the video");
    return;
  }
  const cs = cursorSteps(moved, s, { width: state.W, height: state.H }, state.cur, state.nextInput, tag, c.sprite, c.commandsFile);
  addBranch(state, { steps: cs.steps, out: cs.out, inputs: cs.extraInputs });
  state.files.push({ path: c.commandsFile, content: cs.commands });
  state.summary.push(`cursor ${moved.path.length} segment(s), ${moved.clicks.length} click(s)${s.spotlight ? ", spotlight" : ""}`);
}

function planColor(s: Extract<PipelineStep, { op: "color" }>, state: PlanState, ctx: StepCtx): void {
  const { chain, tag } = ctx;
  const { op: _op, ...co } = s;
  const c = colorParts(co, tag);
  chain(c.video);
  state.summary.push(c.summary);
}

function planOverlay(s: Extract<PipelineStep, { op: "overlay" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, mark, opts, tag } = ctx;
  const media = opts.layers?.[i];
  if (!media) throw new ScreencastError(`Internal: missing layer sizes for step ${at}.`);
  const layers = s.layers.map((l, k) => (l.avoid ? avoidingLayer(l, k, media[k]!, state, opts.clicks?.[i], at) : l));
  const lp = layerSteps(layers, media, { width: state.W, height: state.H, fps: state.fps }, state.dur, state.cur, state.nextInput, tag);
  for (const l of s.layers) {
    mark((l.start ?? 0) + Math.min(0.5, l.transition ?? 0.4), `step ${at} overlay`);
    for (const k of l.keyframes ?? []) mark(k.t, `step ${at} overlay keyframe`);
  }
  addBranch(state, lp);
  state.summary.push(lp.summary);
  const moving = layers.filter((l, k) => s.layers[k]!.avoid && l.keyframes).length;
  if (s.layers.some((l) => l.avoid)) state.summary.push(`overlay: ${moving} layer(s) move for clicks`);
}

/** A layer that avoids clicks (#435), as one with x/y keyframes: the logged
 * clicks moved onto this step's clock and pixels, and the layer's box at its
 * place. Unchanged when no click lands under it. */
function avoidingLayer(l: Layer & { avoid?: boolean }, k: number, m: LayerMedia, state: PlanState, logged: ClickPoint[] | undefined, at: number): Layer {
  const which = `step ${at} layer ${k + 1}`;
  if (!logged) throw new ScreencastError(`Internal: missing clicks for ${which}.`);
  if (l.keyframes?.some((f) => f.x !== undefined || f.y !== undefined || f.width !== undefined) || l.enter === "pop" || l.exit === "pop") {
    throw new ScreencastError(`${which}: avoid moves the layer itself, so it takes no x, y or width keyframes and no pop.`);
  }
  const g = state.geo;
  if (!g) throw new ScreencastError(`${which}: avoid must come before zoom, reframe, backdrop, transform or stabilize; the logged clicks no longer match the frame after them.`);
  const clicks = logged.flatMap((c) => {
    const t = mapTime(c.t, state.timeOps);
    return t === null ? [] : [{ t, x: c.x * g.sx + g.ox, y: c.y * g.sy + g.oy }];
  });
  // The picture as drawn: a circle is cropped to a square of the short side
  // first (decorParts), then any border goes around it (#557).
  const size = layerSize(l, m);
  const side = Math.min(size.w, size.h);
  const [w, h] = l.shape === "circle" ? [side, side] : [size.w, size.h];
  const outset = l.border?.width ?? 0;
  const box = { x: (l.x ?? 0) - outset, y: (l.y ?? 0) - outset, w: w + 2 * outset, h: h + 2 * outset };
  const keys = avoidKeyframes(box, { width: state.W, height: state.H }, clicks, l.start ?? 0, l.end ?? state.dur ?? Infinity);
  if (!keys) return l;
  const { avoid: _avoid, ...rest } = l;
  return { ...rest, keyframes: [...(l.keyframes ?? []), ...keys.map((f) => ({ ...f, x: f.x + outset, y: f.y + outset }))].sort((a, b) => a.t - b.t) };
}

function planText(s: Extract<PipelineStep, { op: "text" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, i, mark, opts } = ctx;
  // Drawn by libass from an .ass written at this frame's size (#423).
  const path = opts.texts?.[i] ?? "<text.ass>";
  const font = opts.textFonts?.[i];
  state.files.push({ path, content: buildTextAss(s.items, state.W, state.H, state.dur, font?.family) });
  for (const it of s.items) mark((it.from ?? 0) + 0.5, `step ${at} text`);
  chain(subtitlesFilter(path, font?.dir ?? opts.fontsDir ?? "<fonts>", null));
  state.summary.push(`text ${s.items.length} item(s)`);
}

function planTransform(s: Extract<PipelineStep, { op: "transform" }>, state: PlanState, ctx: StepCtx): void {
  const { chain } = ctx;
  const { op: _op, ...to } = s;
  const t = transformParts(to, state.W, state.H);
  chain(t.video);
  // Logged positions and fixed boxes no longer line up with a turned or mirrored frame.
  state.geo = null;
  state.W = t.width;
  state.H = t.height;
  state.summary.push(t.summary);
}

function planEnhance(s: Extract<PipelineStep, { op: "enhance" }>, state: PlanState, ctx: StepCtx): void {
  const { chain, i, input, opts, tag } = ctx;
  const { op: _op, ...eo } = s;
  const given = opts.trf?.[i];
  const trf = given ? trfOption(given) : trfPlaceholder(i);
  const e = enhanceParts(eo, { trf, fps: state.fps });
  if (e.detect) {
    // The detect pass decodes the same input through the same graph so
    // far, so it measures the frames the transform will get (#432).
    const detectGraph = [...state.graph, `${state.cur}${e.detect}[${tag}d]`].join(";");
    state.stabilize.push({
      step: i,
      method: "vidstab",
      trf,
      args: ["-y", ...state.inputArgs, "-i", input, ...state.extraInputs, "-filter_complex", detectGraph, "-map", `[${tag}d]`, "-an", "-f", "null", "-"],
    });
  } else if (e.stabilize) state.stabilize.push({ step: i, method: e.stabilize });
  // Stabilizing shifts (and zooms) each frame by its own amount, so
  // logged positions stop matching the frame, as after a zoom (#479).
  if (movesContent(s)) state.geo = null;
  chain(e.video);
  state.summary.push(e.summary);
}

function planFade(s: Extract<PipelineStep, { op: "fade" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, mark, tag } = ctx;
  const f = fadeParts(s, { width: state.W, height: state.H, fps: state.fps }, state.dur, tag);
  if (s.at !== undefined) mark(s.at, `step ${at} fade dip`);
  if (s.in) mark(Math.min(s.in, 0.1), `step ${at} fade in`);
  chain(f.video);
  if (state.hasAudio && f.audio.length > 0) {
    state.audio.push(...f.audio);
    state.audioReencode = true;
  }
  state.summary.push(f.summary);
}

function planFreeze(s: Extract<PipelineStep, { op: "freeze" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, mark, tag } = ctx;
  const f = freezeParts(s.at, s.duration, state.dur, tag, state.fps);
  retime(state, chain, f, { op: "shift", sec: s.duration, at: s.at }, (d) => d + s.duration);
  // After its own shift: the held frame starts where the freeze is.
  mark(s.at, `step ${at} freeze`);
  state.summary.push(`freeze ${s.duration}s at ${s.at}s`);
}

/** Spoken lines (#524), timed on the source's clock and moved through the
 * trims, cuts and speed changes before this step, like markers. fit
 * "freeze" holds the frame where a line would overrun the next one or the
 * end, so the video waits for it; "warn" (default) only says so. The lines
 * are laid over the audio as it is here, which is ducked under them. */
function planNarrate(s: Extract<PipelineStep, { op: "narrate" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, mark, opts, steps, tag } = ctx;
  const n = opts.narration?.[i];
  if (!n) throw new ScreencastError(`step ${at}: narrate has no spoken lines prepared.`);
  const later = steps.slice(i + 1).findIndex((x) => stepEffect(x).clock !== "none");
  if (later !== -1) {
    const x = steps[i + 1 + later]!;
    throw new ScreencastError(`step ${at}: narrate must come after every timing change; step ${i + 2 + later} (${x.op}) would cut or stretch the voice. Move it before the narrate step.`);
  }
  const placed: Placement[] = [];
  const files: string[] = [];
  let dropped = 0;
  let k = 0;
  const hold = (t: number, sec: number) => {
    const d = Math.min(sec, MAX_FREEZE_SEC);
    const f = freezeParts(t, d, state.dur, `${tag}z${k}`, state.fps);
    // Its own label: several holds in one step must not reuse the step's.
    state.graph.push(`${state.cur}${f.video}[${tag}z${k}v]`);
    state.cur = `[${tag}z${k}v]`;
    state.audio.push(f.audio);
    state.audioReencode = true;
    if (state.dur !== null) state.dur += d;
    state.timeOps.push({ op: "shift", sec: d, at: t });
    mark(t, `step ${at} narrate hold`);
    k++;
  };
  for (const line of n.lines) {
    let t = mapTime(line.t, state.timeOps);
    if (t === null || (state.dur !== null && t >= state.dur)) {
      dropped++;
      continue;
    }
    const prev = placed[placed.length - 1];
    const over = prev ? prev.t + prev.durationSec - t : 0;
    if (s.fit === "freeze" && over > 0.05) {
      hold(t, over);
      t = mapTime(line.t, state.timeOps)!;
    }
    placed.push({ t: r3(t), text: line.text, durationSec: line.durationSec });
    files.push(line.file);
  }
  if (placed.length === 0) throw new ScreencastError(`step ${at}: no narrate line falls inside the video as it is at this step.`);
  const last = placed[placed.length - 1]!;
  if (s.fit === "freeze" && state.dur !== null && last.t + last.durationSec > state.dur + 0.05) hold(state.dur, last.t + last.durationSec - state.dur);
  if (dropped > 0) state.warnings.push(`Step ${at}: ${dropped} narrate line(s) fall outside the video after the earlier steps and are not spoken.`);
  if (state.dur !== null) state.warnings.push(...placementWarnings(placed, state.dur).map((w) => `Step ${at}: ${w}`));

  if (state.hasAudio && (s.duck ?? true)) {
    // About -12 dB under the voice while each line plays.
    const spans = placed.map((p) => `between(t,${p.t},${r3(p.t + p.durationSec)})`).join("+");
    state.audio.push(`volume=0.25:enable='${spans}'`);
  }
  if (!state.hasAudio) {
    if (state.dur === null) throw new ScreencastError(`step ${at}: narrate over a video without audio needs its length, which could not be read.`);
    // Silence of the video's length to lay the voice over, as an audio step does (#456).
    state.graph.push(`anullsrc=channel_layout=stereo:sample_rate=${DEFAULT_AUDIO_RATE},atrim=duration=${r3(state.dur)}[${tag}q]`);
    state.audioIn = `[${tag}q]`;
    state.audio.length = 0;
    state.hasAudio = true;
  }
  const mixIn = mixInParts({ add: placed.map((p, j) => ({ file: files[j]!, at: p.t })) }, state.nextInput, state.dur, tag)!;
  state.audio.push(mixIn.fragment);
  addInputs(state, mixIn.inputs);
  state.mixedInAt = at;
  state.audioReencode = true;
  state.summary.push(
    `narrate ${placed.length} line(s), ${n.voice}${k > 0 ? `, ${k} hold(s) so lines fit` : ""}${n.estimated ? " (lengths estimated in a dry run)" : ""}`,
  );
}

function planReverse(s: Extract<PipelineStep, { op: "reverse" }>, state: PlanState, ctx: StepCtx): void {
  const { at, chain, mark, tag } = ctx;
  const mode = s.mode ?? "replace";
  const f = reverseParts(s.start, s.end, mode, state.dur, tag);
  mark(s.start, `step ${at} reverse`);
  // A boomerang adds its reversed copy after the range; replace keeps the length.
  const shift: TimeOp | null = f.addedSec > 0 ? { op: "shift", sec: f.addedSec, at: Math.min(s.end, state.dur ?? s.end) } : null;
  retime(state, chain, f, shift, (d) => (shift ? d + f.addedSec : d));
  state.summary.push(`reverse ${s.start}-${s.end}s${mode === "boomerang" ? " (boomerang)" : ""}`);
}

function planTitleCard(s: Extract<PipelineStep, { op: "title_card" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, opts, out, steps, tag } = ctx;
  // A card goes in front of or after the footage as it is now (#367), in
  // the same graph. Only another card, music or an export may follow, so
  // every edit, probe and logged position is still about the footage.
  if (!steps.slice(i + 1).every((x) => CARD_TAIL.has(x.op))) {
    throw new ScreencastError(`step ${at}: title_card goes after the edits (only title_card, music, export_preset or export_gif may follow).`);
  }
  const a = opts.titles?.[i];
  if (!a) throw new ScreencastError(`Internal: missing title card text for step ${at}.`);
  const intro = (s.at ?? "intro") === "intro";
  // title_card's 96 px at 1080p, kept in proportion to this frame.
  const fontSize = s.fontSize ?? Math.max(8, Math.round((state.H * 96) / 1080));
  const card = titleCardParts(a.textFile, a.fontFile, {
    ...s,
    width: state.W,
    height: state.H,
    fps: r3(state.fps),
    fontSize,
    ...(a.assFile && { assFile: a.assFile }),
    ...(opts.fontsDir && { fontsDir: opts.fontsDir }),
    // The QR's PNG goes beside the card's text file (#434).
    ...(s.qr && { qrFile: a.qrFile ?? qrFileBeside(a.textFile), tag }),
  });
  if (card.ass && a.assFile) state.files.push({ path: a.assFile, content: card.ass });
  if (card.qr) state.files.push({ path: card.qr.file, content: card.qr.png });
  state.graph.push(`${card.color},${card.draw},setsar=1,format=yuv420p[${tag}c]`, `${state.cur}setsar=1,format=yuv420p[${tag}v]`);
  const [first, second] = intro ? ["c", "v"] : ["v", "c"];
  if (state.hasAudio) {
    // The audio so far closes here; the card gets silence of its length.
    state.graph.push(
      `${state.audioIn}${[...state.audio, `aresample=${DEFAULT_AUDIO_RATE}`, "aformat=channel_layouts=stereo"].join(",")}[${tag}a]`,
      `anullsrc=channel_layout=stereo:sample_rate=${DEFAULT_AUDIO_RATE},atrim=duration=${card.duration}[${tag}s]`,
    );
    const pair = (k: string) => `[${tag}${k}][${tag}${k === "c" ? "s" : "a"}]`;
    state.graph.push(`${pair(first)}${pair(second)}concat=n=2:v=1:a=1${out}[${tag}m]`);
    state.audioIn = `[${tag}m]`;
    state.audio.length = 0;
  } else {
    state.graph.push(`[${tag}${first}][${tag}${second}]concat=n=2:v=1:a=0${out}`);
  }
  state.cur = out;
  state.audioReencode = true;
  if (state.dur !== null) state.dur += card.duration;
  // Markers, cues and logged events land after the intro.
  if (intro) state.timeOps.push({ op: "shift", sec: card.duration });
  state.summary.push(`title_card ${intro ? "intro" : "outro"}, ${card.duration}s${card.qr ? `, QR code ${card.qr.side} px${card.qr.plate ? " on a white plate" : ""}` : ""}`);
}

function planMusic(s: Extract<PipelineStep, { op: "music" }>, state: PlanState, ctx: StepCtx): void {
  const { at, i, steps } = ctx;
  // Only an export may follow: later timing edits would cut the music's
  // fades, and later audio probes do not hear it.
  if (!steps.slice(i + 1).every((x) => x.op === "export_preset")) {
    throw new ScreencastError(`step ${at}: music goes last (only export_preset may follow; a GIF has no sound).`);
  }
  if (state.dur === null) throw new ScreencastError(`step ${at}: music needs the video's length, which could not be read.`);
  state.music = { input: state.nextInput, step: s, durationSec: state.dur, at: state.audio.length };
  addInputs(state, ["-stream_loop", "-1", "-i", s.music]);
  state.audioReencode = true;
  state.summary.push(`music${state.hasAudio ? (s.duck ? ", ducked under the audio" : ", mixed with the audio") : ""}`);
}

function planExportPreset(s: Extract<PipelineStep, { op: "export_preset" }>, state: PlanState, ctx: StepCtx): void {
  const { chain, tag } = ctx;
  const p = exportPresetParts(s.platform, s.fit ?? "pad", tag);
  state.geo = null;
  chain(p.vf);
  if (p.af) state.audio.push(p.af);
  state.encode = p.encode;
  state.W = p.width;
  state.H = p.height;
  state.fps = p.fps;
  state.audioReencode = true;
  state.summary.push(`export_preset ${s.platform}`);
}

function planExportGif(s: Extract<PipelineStep, { op: "export_gif" }>, state: PlanState, _ctx: StepCtx): void {
  const { op: _op, ...opts } = s;
  state.gif = opts;
  state.summary.push(`export_gif (${opts.format ?? "gif"}): second stage, size-budget ladder`);
}
