/**
 * The pipeline tool's phases (#368), in the order the handler runs them:
 * resolveRequest (args, recipe, fromEdit), checkSteps (files and filters the
 * steps need, and the clicks a zoom follows), scanIdle, resolveSecrets,
 * prepareAssets, resolvePending (probes and transcripts, re-planning after
 * each), addChapters, and writeSidecars after the render. The handler owns
 * the temporary folder; each phase takes what it needs.
 */
import { basename, dirname, join } from "node:path";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { editOutput, requireInput } from "./editTool.js";
import { errorMessage, ScreencastError } from "./errors.js";
import { probeMedia, hasFilter, requireFfmpeg, runCapture, scriptLongFilters, runFailure } from "./ffmpeg.js";
import { requireFilter } from "./capabilities.js";
import { jobTimeoutMs, runAuxJob, type ToolExtra } from "./jobs.js";
import { planPipeline, probeArgs, sidecarCues, MAX_PIPELINE_STEPS, type AudioMeasurements, type CursorStepAssets, type KeystrokeStepAssets, type NarrationAssets, type PipelinePlan, type SourceInfo } from "./pipeline.js";
import { resolveLines, synthesize, wavDurationSec } from "./narrate.js";
import type { PipelineStep, PipelineStepInput } from "./pipelineStep.js";
import { calloutFonts, prepareCalloutAssets } from "./calloutAssets.js";
import type { CalloutAssets } from "./callout.js";
import type { MediaInfo } from "./probe.js";
import type { RedactRegion } from "./redact.js";
import { trackRegions } from "./track.js";
import type { Quality } from "./targets.js";
import { buildChapters, ffmetadata, markerPoints, markersOrChapters, retimeMarkers, writeMarkers, type Chapter, type Marker, type TimeOp } from "./chapters.js";
import { cursorSpritePath, loadCursor } from "./cursor.js";
import { type ClickPoint, readClicks } from "./zoom.js";
import { DEFAULT_MIN_IDLE_SEC } from "./idle.js";
import { findIdle } from "./idleScan.js";
import { buildLoudnessMeasureArgs, buildNoiseFloorArgs, loudnessTarget, parseLoudnorm, parseNoiseFloor, SilentAudioError } from "./audio.js";
import { TRANSCRIBE_SPAN, buildTranscribeArgs, formatSrt, normalizeCues, parseSrt, resolveWhisperModel, wordCues, type Cue } from "./captions.js";
import { eventPaths } from "./events.js";
import { bundledFontPath, fontFamilyName, resolveFontFileArg, resolveTextFont } from "./fonts.js";
import { mapTime, mapWindow, retimeAss, retimeCues, type Span } from "./timeline.js";
import { applyOverrides, isBuiltinRecipe, recipeSteps, savedRecipe } from "./recipes.js";
import { readEditSpec, retargetSteps, sourceChange, type RetargetMode } from "./editSpec.js";
import { assertReplaceAllowed, samePath } from "./paths.js";
import { assertArgPaths } from "./argPaths.js";
import { DEFAULT_SCAN_FRAMES, scanMatches, scanVideoFrames } from "./ocrScan.js";
import { previewSheetPath } from "./sheet.js";
import { DEFAULT_SECRET_PATTERN } from "./secrets.js";
import { loadBadges, prepareKeystrokeAssets } from "./keystrokes.js";
import { writeRetimedSidecars } from "./sidecarRetime.js";
import { checkLut } from "./color.js";
import { clipLength } from "./produce.js";
import { buildWordAss, isWordStyle } from "./wordCaptions.js";
import { isStillPath, type LayerMedia } from "./layers.js";
import { defaultContainer, resolveExportEncoder, type ExportSpec } from "./export.js";
import { sharesSidecars, sidecarPath } from "./sidecars.js";
import { retimes } from "./stepEffects.js";
import { walkFrameAndClock } from "./frameClock.js";
import { buildSceneScanArgs, parseSceneScan, pickSceneFrames, DEFAULT_SCENE_THRESHOLD } from "./sampling.js";
import type { ExtraExport } from "./extraExports.js";

export interface PipelineArgs {
  input?: string;
  fromEdit?: string;
  /** Apply fromEdit to `input`, a different take (#403). */
  retarget?: RetargetMode;
  steps?: PipelineStepInput[];
  /** A built-in recipe, or a saved one by name (#496). */
  recipe?: string;
  quality?: Quality;
  dryRun?: boolean;
  output?: string;
  overwrite?: boolean;
  chapters?: boolean;
  encode?: ExportSpec;
  /** More deliverables from the same render (#562). */
  exports?: ExtraExport[];
  preview?: boolean | "frames";
  previewRange?: { start: number; end: number };
  /** Internal (timeline parts): the result is read once and deleted (#498). */
  intermediate?: boolean;
}

/** What a call asks for, once args, a recipe and an edit spec are merged. */
export interface PipelineRequest {
  input: string;
  info: MediaInfo;
  src: SourceInfo;
  /** The steps as asked (recipe expanded, spec overrides applied): what an
   * edit spec keeps. */
  steps: PipelineStepInput[];
  /** The recipe to record in the edit spec (the call's, else the spec's). */
  recipe?: string;
  quality: Quality;
  chapters: boolean;
  output: string;
  /** Where a transcript made for captions goes, next to an mp4 result. */
  srtPath: string;
  /** The call's overwrite, for the sidecars written beside the output. */
  overwrite?: boolean;
  /** The last step is export_gif: the chain renders to a temporary mp4 first. */
  gif: boolean;
  timeoutMs: number;
  warnings: string[];
  /** A quick low-resolution look instead of the full render (#430). */
  preview?: { frames: boolean; range?: { start: number; end: number } };
  intermediate?: boolean;
  /** Codec and rate control for the result (#428), and the encoder picked for it. */
  encode?: { spec: ExportSpec; encoder: string; passlog?: string };
}

/** Why a recipe cannot transcribe captions here, or null when it can. */
function transcribeBlocker(): string | null {
  if (!hasFilter("whisper")) return "this ffmpeg has no whisper filter (FFmpeg 8 with whisper.cpp).";
  try {
    resolveWhisperModel(undefined);
    return null;
  } catch {
    return "no whisper model (set SCREENCAST_WHISPER_MODEL).";
  }
}

/** Merge the call's args with a recipe (#244) and an edit spec (#340): given
 * steps replace their same-op steps. Probes the input and picks the output. */
export async function resolveRequest(args: PipelineArgs): Promise<PipelineRequest> {
  const spec = args.fromEdit ? readEditSpec(args.fromEdit) : null;
  if (spec) {
    // The spec's source and step files come from disk, after the per-call
    // check ran: hold them to the same rules.
    assertArgPaths({ input: spec.source.path, steps: spec.steps });
    if (args.recipe) throw new ScreencastError("fromEdit already has its steps; leave recipe out.");
    if (args.retarget) {
      // A new take: its own source, so the stamp check does not apply (#403).
      if (!args.input) throw new ScreencastError("retarget needs input: the new take to apply the edit to.");
    } else {
      if (args.input && !samePath(args.input, spec.source.path)) {
        throw new ScreencastError(`The spec is for ${spec.source.path}, not ${args.input}.`, 'To apply it to another take, add retarget: "all" (or "style").');
      }
      const changed = sourceChange(spec);
      if (changed) throw new ScreencastError(`Cannot re-render ${args.fromEdit}: ${changed}.`, 'Run pipeline on the source again with steps, or apply the spec to a new take with retarget.');
    }
  } else if (args.retarget) {
    throw new ScreencastError("retarget applies an edit spec: pass fromEdit too.");
  }
  const input = args.input ?? spec?.source.path;
  if (!input) throw new ScreencastError("Pass input (or fromEdit).");
  requireInput(input);
  const info = await probeMedia(input);
  const hasAudio = info.audioCodec !== null;
  const warnings: string[] = [];
  let steps = args.steps ?? [];
  if (spec && args.retarget) {
    const geo = { durationSec: clipLength(info), width: info.width ?? 0, height: info.height ?? 0 };
    const base = args.retarget === "style" ? retargetSteps(spec.steps, "style", geo) : { steps: spec.steps, warnings: [] };
    // Given steps replace the spec's first, so they can fix what does not fit.
    const checked = retargetSteps(applyOverrides(base.steps, steps), "all", geo);
    steps = checked.steps;
    warnings.push(...base.warnings, ...(args.retarget === "all" ? checked.warnings : []));
  } else if (spec) steps = applyOverrides(spec.steps, steps);
  if (args.recipe && isBuiltinRecipe(args.recipe)) {
    const logged = readClicks(eventPaths(input).jsonl);
    const r = recipeSteps(args.recipe, {
      hasAudio,
      hasClicks: !!logged && logged.length > 0,
      transcribeBlocker: hasAudio ? transcribeBlocker() : null,
    });
    steps = applyOverrides(r.steps, steps);
    warnings.push(...r.notes);
  } else if (args.recipe) {
    // A team's saved recipe (#496): its steps, with the call's laid over them
    // the same way as a built-in's.
    const saved = savedRecipe(args.recipe).steps;
    // A saved recipe's file paths come from disk, not the call: they get the
    // same check as the call's own arguments (as fromEdit steps do).
    assertArgPaths({ steps: saved });
    steps = applyOverrides(saved, steps);
  }
  if (args.preview && steps.some((s) => s.op === "export_gif" || s.op === "export_preset")) {
    // A preview is a plain small mp4 of the edits (#430).
    steps = steps.filter((s) => s.op !== "export_gif" && s.op !== "export_preset");
    warnings.push("preview leaves out export_gif and export_preset.");
  }
  const last = steps.at(-1);
  if (!last) throw new ScreencastError("Give steps, a recipe, or both.");
  if (steps.length > MAX_PIPELINE_STEPS) throw new ScreencastError(`At most ${MAX_PIPELINE_STEPS} steps.`);
  if (!info.width || !info.height) throw new ScreencastError(`Could not read the size of ${input}.`);
  const gif = last.op === "export_gif";
  const encodeSpec = args.preview ? undefined : (args.encode ?? spec?.encode);
  if (encodeSpec && (gif || last.op === "export_preset")) throw new ScreencastError("encode does not combine with export_preset or export_gif, which set their own encoding.");
  const ext = gif ? `.${last.format ?? "gif"}` : encodeSpec ? `.${encodeSpec.container ?? defaultContainer(encodeSpec.codec ?? "h264")}` : ".mp4";
  const output = editOutput(args.output, args.preview ? "preview" : "pipeline", ext, { overwrite: args.overwrite, anyContainer: gif || !!encodeSpec });
  let encode: PipelineRequest["encode"];
  if (encodeSpec) {
    const pick = await resolveExportEncoder(encodeSpec);
    if (pick.note) warnings.push(pick.note);
    encode = { spec: encodeSpec, encoder: pick.encoder };
  }
  // A transcript made for captions goes next to an mp4 result; like the
  // output, an existing file there is only replaced with overwrite (#256).
  const srtPath = sidecarPath(output, "srt");
  const transcribes = !gif && steps.some((s) => s.op === "burn_subtitles" && s.transcribe);
  if (transcribes) assertReplaceAllowed(srtPath, args.overwrite);
  // So does the contact sheet of a preview with frames, beside a path the
  // caller chose (#454).
  const sheetPath = previewSheetPath(output);
  if (args.preview === "frames" && args.output) assertReplaceAllowed(sheetPath, args.overwrite);
  const recipe = args.recipe ?? spec?.recipe;
  return {
    input,
    info,
    // The video stream's length, as timeline and concat use (#205, #487);
    // the container may run longer on its audio.
    src: { width: info.width, height: info.height, fps: info.fps ?? 30, durationSec: clipLength(info), hasAudio },
    steps,
    ...(recipe && { recipe }),
    quality: args.quality ?? spec?.quality ?? "standard",
    chapters: args.chapters ?? spec?.chapters ?? false,
    output,
    srtPath,
    ...(args.overwrite && { overwrite: true }),
    gif,
    timeoutMs: jobTimeoutMs(info.durationSec),
    warnings,
    ...(encode && { encode }),
    ...(args.preview && { preview: { frames: args.preview === "frames", ...(args.previewRange && { range: args.previewRange }) } }),
    ...(args.intermediate && { intermediate: true }),
  };
}

/** Check the files and ffmpeg filters the steps need before any work, and
 * read the clicks each zoom step follows or rings. */
export function checkSteps(steps: readonly PipelineStepInput[], input: string): Record<number, ClickPoint[]> {
  const clicks: Record<number, ClickPoint[]> = {};
  for (const [i, s] of steps.entries()) {
    const check = STEP_CHECKS[s.op] as StepCheck<PipelineStepInput> | undefined;
    check?.(s, { at: i + 1, i, input, clicks });
  }
  return clicks;
}

/** What a step's check reads besides the step: its index (`at` is 1-based,
 * for messages), the pipeline input, and where zoom steps put their clicks. */
interface CheckCtx {
  at: number;
  i: number;
  input: string;
  clicks: Record<number, ClickPoint[]>;
}
type StepCheck<S> = (s: S, ctx: CheckCtx) => void;

const mustExist = (file: string, what: string, at: number) => {
  if (!existsSync(file)) throw new ScreencastError(`step ${at}: ${what} not found: ${file}`);
};

/** Per-op checks run before any work (#478); an op without one needs none. */
const STEP_CHECKS: { [K in PipelineStepInput["op"]]?: StepCheck<Extract<PipelineStepInput, { op: K }>> } = {
  burn_subtitles: (s, { at }) => {
    requireFilter("subtitles", "libass");
    if (s.subtitles) mustExist(s.subtitles, "subtitles file", at);
    if (isWordStyle(s.style) && s.subtitles && /\.(ass|ssa)$/i.test(s.subtitles)) {
      throw new ScreencastError(`step ${at}: word-by-word styles need an .srt (word timing), not an .ass file.`);
    }
    if (s.transcribe) {
      if (!hasFilter("whisper")) throw new ScreencastError(`step ${at}: transcribe needs FFmpeg 8 built with whisper.cpp (no whisper filter here).`);
      resolveWhisperModel(undefined);
    }
  },
  color: (s, { at }) => {
    if (!s.lut) return;
    try {
      checkLut(s.lut);
    } catch (err) {
      if (err instanceof ScreencastError) throw new ScreencastError(`step ${at}: ${err.message}`);
      throw err;
    }
  },
  title_card: (s, { at }) => {
    if (s.bgImage) mustExist(s.bgImage, "background image", at);
  },
  text: () => {
    requireFilter("subtitles", "libass", " for text");
  },
  overlay: (s, { at, i, input, clicks }) => {
    for (const l of s.layers) mustExist(l.file, "overlay file", at);
    if (!s.layers.some((l) => l.avoid)) return;
    // Layers that avoid clicks (#435) move by the logged clicks.
    const path = s.events ?? eventPaths(input).jsonl;
    const logged = readClicks(path);
    if (!logged) throw new ScreencastError(`step ${at}: avoid needs an event log; none at ${path}. Record with start_recording events: true, or pass events.`);
    clicks[i] = logged;
  },
  audio: (s, { at }) => {
    for (const f of [...(s.add ?? []).map((a) => a.file), ...(s.replace ? [s.replace.file] : [])]) mustExist(f, "audio file", at);
  },
  music: (s, { at }) => mustExist(s.music, "music file", at),
  backdrop: (s, { at }) => {
    if (s.image) mustExist(s.image, "background image", at);
  },
  zoom: (s, { at, i, input, clicks }) => {
    if (s.follow !== "clicks" && !s.highlightClicks) return;
    const path = eventPaths(input).jsonl;
    const logged = readClicks(path);
    if (!logged) throw new ScreencastError(`step ${at}: no event log at ${path}; record with start_recording events: true.`);
    clicks[i] = logged;
  },
};

/** cut_idle: scan the source once for idle stretches; planPipeline moves them
 * onto the step's timeline. Undefined without a cut_idle step. */
export async function scanIdle(ffmpeg: string, req: PipelineRequest, signal?: AbortSignal): Promise<Span[] | undefined> {
  const at = req.steps.findIndex((s) => s.op === "cut_idle");
  const step = req.steps[at];
  if (step?.op !== "cut_idle") return undefined;
  const total = req.src.durationSec;
  if (total === null) throw new ScreencastError(`Could not read the duration of ${req.input}.`);
  // A stretch minIdleSec long at the step is longer in the source after a speed-up.
  const speedUp = req.steps.slice(0, at).reduce((f, x) => (x.op === "speed" && x.factor ? f * x.factor : f), 1);
  const { idle } = await findIdle(ffmpeg, req.input, {
    minIdleSec: (step.minIdleSec ?? DEFAULT_MIN_IDLE_SEC) * speedUp,
    useAudio: req.src.hasAudio,
    duration: total,
    sensitivity: step.sensitivity,
    ignoreRegions: step.ignoreRegions,
    basis: step.basis,
    timeoutMs: req.timeoutMs,
    signal,
  });
  return idle;
}

/** Source pixels -> the frame at a redact step (x * sx + ox), through the
 * crops and scales before it (#384). Throws on a step that moves the content
 * (reframe, zoom, backdrop, transform, stabilize): a fixed box cannot follow
 * it. The walk is shared with clockOps and trimWindow (#479). */
export function secretsFrame(before: PipelineStepInput[], at: number, src: { width: number; height: number }) {
  const w = walkFrameAndClock(before, { ...src, durationSec: null });
  if (!w.geo) throw new ScreencastError(`step ${at}: put a redact with secrets before ${w.movedBy}; it finds boxes in the source's pixels.`);
  return { g: w.geo, width: w.width, height: w.height };
}

/** A source-pixel box in the step's frame, clipped to it; null when the box
 * falls outside (cropped away). */
export function mapBox(
  r: { x: number; y: number; width: number; height: number },
  frame: { g: { sx: number; sy: number; ox: number; oy: number }; width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  const { g } = frame;
  const x0 = Math.max(0, Math.floor(r.x * g.sx + g.ox));
  const y0 = Math.max(0, Math.floor(r.y * g.sy + g.oy));
  const x1 = Math.min(frame.width, Math.ceil((r.x + r.width) * g.sx + g.ox));
  const y1 = Math.min(frame.height, Math.ceil((r.y + r.height) * g.sy + g.oy));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The trim and cut steps in `before` as timing ops, from a source of `total`
 * seconds: what moves a source time onto the clock of the step after them
 * (#442). The other steps that change the clock are refused before a redact
 * that reads the source. Pure. */
export function clockOps(before: readonly PipelineStepInput[], total: number | null): TimeOp[] {
  return walkFrameAndClock(before, { width: 1, height: 1, durationSec: total }).timeOps;
}

/** A time on the clock after `ops` (trims and cuts, as clockOps gives them),
 * back on the source's. A time at a cut's join is the cut's end. Pure. */
export function unmapTime(t: number, ops: readonly TimeOp[]): number {
  let v = t;
  for (const op of [...ops].reverse()) {
    if (op.op === "trim") v += op.start;
    else if (op.op === "cut") {
      for (const c of op.spans) {
        if (v < c.start) break;
        v += c.end - c.start;
      }
    }
  }
  return v;
}

/** Scene-change times in the range (relative to its start), at most the
 * scan cap; none when the scan cannot run (#564). */
async function sceneTimes(input: string, range: { start: number; duration: number } | null, signal?: AbortSignal): Promise<number[]> {
  try {
    const { ffmpeg } = requireFfmpeg();
    const res = await runCapture(ffmpeg, buildSceneScanArgs(input, DEFAULT_SCENE_THRESHOLD, range ?? undefined), jobTimeoutMs(range?.duration ?? null), { signal });
    if (res.code !== 0) return [];
    return pickSceneFrames(parseSceneScan(res.stdout), DEFAULT_SCAN_FRAMES).filter((t) => t > 0);
  } catch {
    return [];
  }
}

/** What a rendered output still shows that matches a redact step's secret
 * pattern (#564): read between the first scan's samples, masked. */
export async function verifySecrets(
  output: string,
  steps: ReadonlyArray<{ op: string; secrets?: unknown; verify?: boolean }>,
  signal?: AbortSignal,
): Promise<Array<{ t: number; text: string }> | null> {
  // The steps as given: a secrets redact that found nothing is dropped later.
  const step = steps.find((s) => s.op === "redact" && !!s.secrets && s.verify === true);
  if (!step) return null;
  const pattern = typeof step.secrets === "string" ? step.secrets : DEFAULT_SECRET_PATTERN;
  const info = await probeMedia(output);
  const total = info.videoDurationSec ?? info.durationSec ?? 0;
  const everySec = Math.max(1, Math.ceil(total / DEFAULT_SCAN_FRAMES));
  const dir = mkdtempSync(join(tmpdir(), "screencast-verify-"));
  try {
    const scan = await scanVideoFrames(output, { everySec, maxFrames: DEFAULT_SCAN_FRAMES, phaseSec: everySec / 2 }, dir, signal);
    const mask = (s: string) => `${s.slice(0, 4)}****`;
    return scanMatches(scan, pattern, true).matches.slice(0, 20).map((m) => ({ t: m.t, text: mask(m.text) }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Secrets (#341): OCR the source for on-screen secrets and give each hit a
 * timed region on its redact step's timeline (moved through earlier trims
 * and cuts, a hit only inside a cut dropped (#442), and
 * mapped through earlier crops and scales). Returns the steps ready to plan;
 * a redact left with no regions is dropped. A dry run keeps a secrets step
 * with a placeholder region, so its plan matches the render's. */
export async function resolveSecrets(req: PipelineRequest, dryRun: boolean, signal?: AbortSignal): Promise<PipelineStep[]> {
  let found = 0;
  const density: string[] = [];
  let scanned = false;
  const out: PipelineStep[] = [];
  for (const [i, s] of req.steps.entries()) {
    if (s.op !== "redact") {
      out.push(s);
      continue;
    }
    let regions: RedactRegion[] = [...(s.regions ?? [])];
    if (regions.some((r) => r.track) && !dryRun) {
      // Tracked regions (#427) follow their content on the source's clock
      // and pixels, then come back onto this step's.
      const before = req.steps.slice(0, i);
      if (before.some(retimes)) {
        throw new ScreencastError(`step ${i + 1}: put a redact with track before speed, cut_idle, freeze and reverse; it tracks on the source's clock.`);
      }
      // Trims and cuts before this step (#442): its times go back to the
      // source's to track, and the tracked points come forward again.
      const ops = clockOps(before, req.src.durationSec);
      const frame = secretsFrame(before, i + 1, { width: req.src.width, height: req.src.height });
      const { g } = frame;
      const toSrc = (r: RedactRegion) => ({
        ...r,
        x: Math.max(0, Math.round((r.x - g.ox) / g.sx)),
        y: Math.max(0, Math.round((r.y - g.oy) / g.sy)),
        width: Math.max(1, Math.round(r.width / g.sx)),
        height: Math.max(1, Math.round(r.height / g.sy)),
        start: unmapTime(r.start ?? 0, ops),
        ...(r.end !== undefined && { end: unmapTime(r.end, ops) }),
      });
      const paths = await trackRegions(req.input, regions.map(toSrc), { width: req.src.width, height: req.src.height, durationSec: req.src.durationSec }, signal);
      regions = regions.map((r, k) => {
        const p = paths[k];
        if (!p) return r;
        const pts = p.flatMap((q) => {
          const t = mapTime(q.t, ops);
          if (t === null) return [];
          return [{ ...q, t: Math.round(t * 1000) / 1000, x: Math.round(q.x * g.sx + g.ox), y: Math.round(q.y * g.sy + g.oy), ...(q.grow && { grow: Math.round(q.grow * g.sx) }) }];
        });
        // Points inside a cut all land on its join: keep the one from its end.
        const path = pts.filter((q, n) => n === pts.length - 1 || pts[n + 1]!.t > q.t);
        return path.length > 0 ? { ...r, path } : r;
      });
      req.warnings.push(`Step ${i + 1}: tracked ${paths.filter(Boolean).length} moving region(s).`);
    }
    if (s.secrets) {
      const before = req.steps.slice(0, i);
      if (before.some(retimes)) {
        throw new ScreencastError(`step ${i + 1}: put a redact with secrets before speed, cut_idle, freeze and reverse; it scans the source's clock.`);
      }
      // The trims before the first cut pick the window to scan; the cuts (and
      // any trims after them) then move each hit onto this step's clock (#442).
      const firstCut = before.findIndex((x) => x.op === "cut");
      const lead = firstCut < 0 ? before : before.slice(0, firstCut);
      const offset = lead.reduce((o, x) => (x.op === "trim" ? o + x.start : o), 0);
      const frame = secretsFrame(before, i + 1, { width: req.src.width, height: req.src.height });
      if (dryRun) {
        req.warnings.push(`Step ${i + 1}: the secret scan runs when rendering, not in a dry run.`);
        if (regions.length === 0) regions.push({ x: 0, y: 0, width: 2, height: 2 });
      } else {
        scanned = true;
        const scanDir = mkdtempSync(join(tmpdir(), "screencast-secrets-"));
        try {
          const total = req.src.durationSec ?? 0;
          // Scan only what the leading trims keep (#391); its times are then
          // already on the trimmed clock.
          const range = total > 0 ? trimWindow(lead, total) : null;
          const shift = range ? 0 : offset;
          const later = firstCut < 0 ? [] : clockOps(before.slice(firstCut), range?.duration ?? null);
          const everySec = Math.max(1, Math.ceil((range?.duration ?? total) / DEFAULT_SCAN_FRAMES));
          // Every new screen is read at least once: the scene changes too,
          // not only the even grid (#564).
          const scenes = await sceneTimes(req.input, range, signal);
          const scan = await scanVideoFrames(
            req.input,
            { everySec, maxFrames: DEFAULT_SCAN_FRAMES, ...(range && { range }), extraTimes: scenes },
            scanDir,
            signal,
          );
          density.push(`every ${Math.round(scan.step * 10) / 10}s${scan.extraRead ? ` plus ${scan.extraRead} scene change(s)` : ""}`);
          const pattern = typeof s.secrets === "string" ? s.secrets : DEFAULT_SECRET_PATTERN;
          for (const r of scanMatches(scan, pattern, true).redactRegions) {
            if (r.end - shift <= 0) continue;
            // Null: the hit is only on screen in time a cut (or a later trim) removes.
            const when = mapWindow(Math.max(0, r.start - shift), r.end - shift, later);
            if (!when) continue;
            const box = mapBox(r, frame);
            if (!box) continue;
            regions.push({ ...box, start: when[0], end: when[1] });
            found++;
          }
        } finally {
          rmSync(scanDir, { recursive: true, force: true });
        }
      }
    } else if (regions.length === 0) {
      throw new ScreencastError(`step ${i + 1}: redact needs regions, or secrets: true to find them.`);
    }
    if (regions.length > 0) out.push({ ...s, regions });
  }
  if (scanned) {
    const how = density.length > 0 ? ` (read ${density.join("; ")})` : "";
    req.warnings.push(found > 0 ? `Covered ${found} on-screen secret region(s)${how}.` : `No on-screen secrets found${how}.`);
  }
  if (out.length === 0) throw new ScreencastError("Nothing to render: the only step was a redact that found no secrets.");
  return out;
}

/** The source window the trim steps in `before` keep, from a source of
 * `total` seconds: where it starts and how long it is. `before` holds trims
 * only (the steps before the first cut). Pure. */
export function trimWindow(before: readonly PipelineStepInput[], total: number): { start: number; duration: number } {
  const w = walkFrameAndClock(before, { width: 1, height: 1, durationSec: total });
  const start = w.timeOps.reduce((o, op) => (op.op === "trim" ? o + op.start : o), 0);
  return { start: Math.round(start * 1000) / 1000, duration: Math.round((w.durationSec ?? total) * 1000) / 1000 };
}

interface PipelineAssets {
  callouts: Record<number, CalloutAssets>;
  fallbackFonts: Array<{ step: number; item: number; fontFile: string }>;
  keystrokes: Record<number, KeystrokeStepAssets>;
  cursor: Record<number, CursorStepAssets>;
  titles: Record<number, { textFile: string; fontFile: string; assFile?: string }>;
  texts: Record<number, string>;
  /** A text step's own font (#439): its family, and a folder holding only it. */
  textFonts: Record<number, { family: string; dir: string }>;
  layers: Record<number, LayerMedia[]>;
  narration: Record<number, NarrationAssets>;
}

/** A dry run speaks nothing: about 15 characters a second at rate 1. */
const estimatedSpeechSec = (text: string, rate = 1) => Math.round((text.length / 15 / rate) * 1000) / 1000;

const stepWarning = (i: number, w: string) => `Step ${i}, ${w.charAt(0).toLowerCase()}${w.slice(1)}`;

/** Files the drawing steps need, written under `work` (a dry run plans with
 * placeholder paths). Fonts are chosen either way, so a dry run reports
 * missing glyphs too (#231). Keystroke badges and the cursor (#170) are
 * planned on the source's clock; planPipeline moves them through earlier
 * timing changes, crops and scales. */
export async function prepareAssets(steps: readonly PipelineStep[], req: PipelineRequest, work: string, dryRun: boolean): Promise<PipelineAssets> {
  const a: PipelineAssets = { callouts: {}, fallbackFonts: [], keystrokes: {}, cursor: {}, titles: {}, texts: {}, textFonts: {}, layers: {}, narration: {} };
  for (const [i, s] of steps.entries()) {
    const prepare = ASSET_PREPARERS[s.op] as AssetPreparer<PipelineStep> | undefined;
    await prepare?.(s, { a, dryRun, i, req, work });
  }
  return a;
}

/** What a step's preparer reads and fills: the assets so far, the request
 * (for its input and warnings), the step index and the work folder. */
interface PrepareCtx {
  a: PipelineAssets;
  dryRun: boolean;
  i: number;
  req: PipelineRequest;
  work: string;
}
type AssetPreparer<S> = (s: S, ctx: PrepareCtx) => void | Promise<void>;

/** Per-op asset preparation (#478); an op without one draws nothing from files. */
const ASSET_PREPARERS: { [K in PipelineStep["op"]]?: AssetPreparer<Extract<PipelineStep, { op: K }>> } = {
  callout: async (s, { a, dryRun, i, req, work }) => {
    const c = dryRun
      ? {
          fontFile: "<font>",
          textFiles: s.items.map((c) => (c.type === "text" ? "<text>" : null)),
          arrowFiles: s.items.map((c) => (c.type === "arrow" ? "<arrow.png>" : null)),
          ...calloutFonts(s.items, s.fontFile),
        }
      : await prepareCalloutAssets(s.items, work, `s${i}_`, s.fontFile);
    a.callouts[i] = c;
    a.fallbackFonts.push(...c.fallbackFonts.map((f) => ({ step: i, ...f })));
    req.warnings.push(...c.warnings.map((w) => stepWarning(i, w)));
  },
  keystroke_overlay: (s, { a, dryRun, i, req, work }) => {
    const { badges } = loadBadges(req.input, s.events, s);
    const labels = [...new Set(badges.map((b) => b.label))];
    const k = prepareKeystrokeAssets(labels, dryRun ? null : work, `s${i}_`, s.fontFile);
    a.keystrokes[i] = { badges, fontFile: k.fontFile, textFiles: k.textFiles };
    req.warnings.push(...k.warnings.map((w) => stepWarning(i, w)));
  },
  cursor: (s, { a, dryRun, i, req, work }) => {
    a.cursor[i] = {
      plan: loadCursor(req.input, s.events, s, req.src.durationSec),
      sprite: cursorSpritePath(),
      commandsFile: dryRun ? `<cursor ${i}.cmd>` : join(work, `s${i}_cursor.cmd`),
    };
  },
  text: (s, { a, dryRun, i, work }) => {
    a.texts[i] = dryRun ? `<text ${i}.ass>` : join(work, `s${i}_text.ass`);
    if (!s.fontFile) return;
    const file = resolveFontFileArg(s.fontFile);
    const family = fontFamilyName(file);
    if (!family) throw new ScreencastError(`step ${i + 1}: could not read the family name of ${s.fontFile}.`, "Pass a .ttf, .otf or .ttc font file.");
    // libass loads every file in fontsdir, so give it a folder with just this font.
    const dir = dryRun ? "<fonts>" : join(work, `s${i}_fonts`);
    if (!dryRun) {
      mkdirSync(dir, { recursive: true });
      copyFileSync(file, join(dir, basename(file)));
    }
    a.textFonts[i] = { family, dir };
  },
  overlay: async (s, { a, i }) => {
    // Layer sizes, so slides, pops and blends know their extent (#422).
    a.layers[i] = await Promise.all(
      s.layers.map(async (l, k) => {
        const info = await probeMedia(l.file);
        if (!info.width || !info.height) throw new ScreencastError(`step ${i + 1}: could not read the size of layer ${k + 1} (${l.file}).`);
        return { width: info.width, height: info.height, still: isStillPath(l.file) };
      }),
    );
  },
  narrate: async (s, { a, dryRun, i, req, work }) => {
    // Times and markers are the source's; the planner moves them through earlier steps (#524).
    const markers = s.lines.some((l) => l.marker !== undefined) ? (await markersOrChapters(req.input)).markers : [];
    let lines;
    try {
      lines = resolveLines(s.lines, markers);
    } catch (err) {
      if (err instanceof ScreencastError) throw new ScreencastError(`step ${i + 1}: ${err.message}`, err.hint);
      throw err;
    }
    if (dryRun) {
      a.narration[i] = { lines: lines.map((l, k) => ({ ...l, file: `<narrate ${i}.${k}.wav>`, durationSec: estimatedSpeechSec(l.text, s.rate) })), voice: s.voice ?? "default voice", estimated: true };
      return;
    }
    if (process.platform !== "win32") throw new ScreencastError(`step ${i + 1}: narrate speaks with the Windows speech engine, which this system does not have.`);
    const files = lines.map((_, k) => join(work, `s${i}_line${k}.wav`));
    const voice = await synthesize(lines.map((l, k) => ({ text: l.text, path: files[k]! })), { voice: s.voice, rate: s.rate });
    a.narration[i] = { lines: lines.map((l, k) => ({ ...l, file: files[k]!, durationSec: wavDurationSec(readFileSync(files[k]!)) })), voice };
  },
  title_card: (s, { a, dryRun, i, req, work }) => {
    // The text goes in a file, like title_card's, so it needs no filter escaping (#367).
    const font = resolveTextFont(s.text, { weight: s.bold === false ? "regular" : "bold", fontFile: s.fontFile });
    const textFile = dryRun ? `<title ${i}.txt>` : join(work, `s${i}_title.txt`);
    if (!dryRun) writeFileSync(textFile, s.text);
    const styled = !!(s.subtitle || (s.animation && s.animation !== "none"));
    a.titles[i] = { textFile, fontFile: font.fontFile, ...(styled && { assFile: dryRun ? `<title ${i}.ass>` : join(work, `s${i}_title.ass`) }) };
    if (font.fallback) a.fallbackFonts.push({ step: i, item: 0, fontFile: font.fontFile });
    if (font.warning) req.warnings.push(stepWarning(i, font.warning));
  },
};

/** Plans the steps; `chaptersFile` adds an FFMETADATA input. */
type Planner = (chaptersFile?: string) => PipelinePlan;

/** A planner over the steps and assets, with the probe results it is given
 * so far (filled in by resolvePending). */
export function makePlanner(
  steps: PipelineStep[],
  req: PipelineRequest,
  assets: PipelineAssets,
  measured: {
    idle?: Span[];
    clicks: Record<number, ClickPoint[]>;
    audio: Record<number, AudioMeasurements>;
    subtitles: Record<number, string>;
    words?: Record<number, { cues: Cue[]; assPath: string }>;
  },
  target: string,
): Planner {
  const fontsDir = dirname(bundledFontPath("regular"));
  return (chaptersFile) =>
    planPipeline(req.input, target, steps, req.src, assets.callouts, req.quality, {
      keystrokes: assets.keystrokes,
      cursor: assets.cursor,
      titles: assets.titles,
      layers: assets.layers,
      texts: assets.texts,
      textFonts: assets.textFonts,
      narration: assets.narration,
      ...(req.encode && { export: req.encode }),
      ...(req.preview && { preview: { ...(req.preview.range && { range: req.preview.range }) } }),
      ...(req.intermediate && { intermediate: true }),
      idle: measured.idle,
      clicks: measured.clicks,
      audio: measured.audio,
      subtitles: measured.subtitles,
      words: measured.words,
      fontsDir,
      chaptersFile,
    });
}

/** A transcript's cues, on its burn_subtitles step's timeline, and how many
 * timing changes came before that step. */
export interface Transcript {
  cues: Cue[];
  opsBefore: number;
}

/** Run the plan's pending probes in step order, re-planning after each, since
 * each one hears the audio as the earlier steps leave it. Fills `audio` and
 * `subtitles` (which the planner reads) and returns the final plan and the
 * transcript made for captions, if any. A whisper pass, the slow one, runs as
 * a tracked job reporting the first TRANSCRIBE_SPAN of the tool's progress
 * (#494); `transcribed` says it ran, so the later passes take the rest. */
export async function resolvePending(
  ffmpeg: string,
  steps: readonly PipelineStep[],
  req: PipelineRequest,
  plan: Planner,
  out: { audio: Record<number, AudioMeasurements>; subtitles: Record<number, string>; words?: Record<number, { cues: Cue[]; assPath: string }> },
  work: string,
  extra?: ToolExtra,
): Promise<{ plan: PipelinePlan; transcript?: Transcript; transcribed: boolean }> {
  const signal = extra?.signal;
  let current = plan();
  let transcript: Transcript | undefined;
  let transcribed = false;
  for (let n = 0; current.pending.length > 0; n++) {
    const p = current.pending[0]!;
    if (n > steps.length * 3) throw new ScreencastError(`Internal: step ${p.step + 1} ${p.kind} did not resolve.`);
    const s = steps[p.step];
    const capture = async (base: string[]) => {
      const sc = scriptLongFilters(probeArgs(base, p));
      try {
        const r = await runCapture(ffmpeg, sc.args, req.timeoutMs, { signal });
        if (r.code !== 0) throw runFailure(`step ${p.step + 1} ${p.kind} scan`, r);
        return r;
      } finally {
        sc.cleanup();
      }
    };
    if (p.kind === "noisefloor") {
      out.audio[p.step] = { ...out.audio[p.step], floorDb: parseNoiseFloor((await capture(buildNoiseFloorArgs(req.input))).stdout) };
    } else if (p.kind === "loudness" && s?.op === "audio") {
      const r = await capture(buildLoudnessMeasureArgs(req.input, loudnessTarget(s.normalize)));
      try {
        out.audio[p.step] = { ...out.audio[p.step], loudness: parseLoudnorm(r.stderr) };
      } catch (err) {
        // Only a silent track is skipped; a missing or broken report is an error (#487).
        if (!(err instanceof SilentAudioError)) throw err;
        req.warnings.push(`Step ${p.step + 1}: the audio is silent; not normalized.`);
        out.audio[p.step] = { ...out.audio[p.step], silent: true };
      }
    } else if (p.kind === "transcribe" && s?.op === "burn_subtitles") {
      const raw = join(work, `s${p.step}_raw.srt`);
      const wordStyle = isWordStyle(s.style) ? s.style : null;
      const args = probeArgs(buildTranscribeArgs(req.input, resolveWhisperModel(undefined), raw, "auto", !!wordStyle), p);
      await runAuxJob(args, { durationSec: req.src.durationSec, inputDurationSec: req.info.durationSec, extra, span: [0, TRANSCRIBE_SPAN] });
      transcribed = true;
      const parsed = existsSync(raw) ? parseSrt(readFileSync(raw, "utf8")) : [];
      const cues = wordStyle ? wordCues(parsed) : normalizeCues(parsed);
      const file = join(work, `s${p.step}.srt`);
      out.subtitles[p.step] = cues.length > 0 ? file : "";
      if (cues.length > 0) {
        // Word-level cues make a poor sidecar; keep the caption lines instead.
        transcript = { cues: wordStyle ? buildWordAss(cues, 1920, 1080, wordStyle, s).lines : cues, opsBefore: p.ops.length };
        writeFileSync(file, formatSrt(cues));
      } else req.warnings.push(`Step ${p.step + 1}: no speech was recognised; no captions.`);
    } else if (p.kind === "subtitles" && s?.op === "burn_subtitles" && s.subtitles) {
      // The file is on the source's clock; move it past earlier trims, speed and cuts.
      if (p.ops.length === 0) out.subtitles[p.step] = s.subtitles;
      else {
        const text = readFileSync(s.subtitles, "utf8");
        const ass = /\.(ass|ssa)$/i.test(s.subtitles);
        // Word styles fold punctuation cues into their words first, as the
        // burn_subtitles tool does; normalizing alone drops them (#624).
        const cues = isWordStyle(s.style) ? wordCues(parseSrt(text)) : normalizeCues(parseSrt(text));
        const moved = ass ? retimeAss(text, p.ops) : formatSrt(retimeCues(cues, p.ops));
        const file = join(work, `s${p.step}${ass ? ".ass" : ".srt"}`);
        writeFileSync(file, moved);
        out.subtitles[p.step] = ass || moved.trim() ? file : "";
      }
    } else {
      throw new ScreencastError(`Internal: step ${p.step + 1} cannot resolve ${p.kind}.`);
    }
    // Word styles read the step's cues back from the file it will burn (#424).
    const done = out.subtitles[p.step];
    if (s?.op === "burn_subtitles" && isWordStyle(s.style) && done && (p.kind === "transcribe" || p.kind === "subtitles")) {
      out.words = out.words ?? {};
      out.words[p.step] = { cues: wordCues(parseSrt(readFileSync(done, "utf8"))), assPath: join(work, `s${p.step}_words.ass`) };
    }
    current = plan();
  }
  return { plan: current, ...(transcript && { transcript }), transcribed };
}

/** Chapters (#174): the input's markers, re-timed through the plan's trims and
 * speed changes, muxed from an FFMETADATA input. Returns the re-planned plan
 * when chapters were added. */
export async function addChapters(
  plan: PipelinePlan,
  planner: Planner,
  req: PipelineRequest,
  work: string,
  dryRun: boolean,
  signal?: AbortSignal,
): Promise<{ plan: PipelinePlan; chapters: Chapter[]; markers: Marker[] }> {
  const none = { plan, chapters: [], markers: [] };
  const found = plan.gif ? null : await markersOrChapters(req.input, signal);
  if (!found) {
    req.warnings.push("chapters: a GIF/WebP cannot hold chapters; none written.");
    return none;
  }
  if (found.markers.length === 0) {
    req.warnings.push("chapters: the input has no markers (add_marker) or chapters; none written.");
    return none;
  }
  const markers = retimeMarkers(found.markers, plan.timeOps);
  const chapters = plan.durationSec ? buildChapters(markerPoints(markers), plan.durationSec) : [];
  if (chapters.length === 0) {
    req.warnings.push("chapters: no marker falls inside the result; none written.");
    return none;
  }
  const file = dryRun ? "<chapters.txt>" : join(work, "chapters.txt");
  if (!dryRun) writeFileSync(file, ffmetadata(chapters));
  return { plan: planner(file), chapters, markers };
}

/** After an mp4 render: the transcript (moved onto the output's timeline),
 * the re-timed markers, and the input's event, log and perf sidecars (#352)
 * next to the output. Each is best effort. */
export function writeSidecars(
  req: PipelineRequest,
  plan: PipelinePlan,
  transcript: Transcript | undefined,
  markers: Marker[],
): { subtitlesPath?: string; markersPath?: string; eventsPath?: string; logsPath?: string; perfPath?: string } {
  const out: ReturnType<typeof writeSidecars> = {};
  // The transcript is keyed on the base name (demo.srt): an output with the
  // input's base name in its folder would write over the input's own (#394).
  // Markers carry the output's full name, so they are its own file.
  const shared = sharesSidecars(req.input, req.output);
  if (shared && transcript) {
    req.warnings.push("Subtitles were not written beside the output: it has the input's base name in the same folder, so they would replace the input's own.");
  }
  if (transcript && !shared) {
    try {
      const cues = sidecarCues(transcript.cues, plan.timeOps, transcript.opsBefore);
      if (cues.length > 0) {
        writeFileSync(req.srtPath, formatSrt(cues));
        out.subtitlesPath = req.srtPath;
      }
    } catch (err) {
      req.warnings.push(`Subtitles were not written beside the output: ${errorMessage(err)}`);
    }
  }
  if (markers.length > 0) {
    try {
      const kept = markers.filter((m) => m.t < (plan.durationSec ?? Infinity));
      assertReplaceAllowed(sidecarPath(req.output, "markers.json"), req.overwrite);
      out.markersPath = writeMarkers(req.output, kept, undefined, sidecarPath(req.output, "markers.json"));
    } catch (err) {
      // The chapters are in the file; only the sidecar is missing.
      req.warnings.push(`The markers sidecar was not written: ${errorMessage(err)}`);
    }
  }
  const { note, ...sidecars } = writeRetimedSidecars(req.input, req.output, plan);
  if (note) req.warnings.push(note);
  return { ...out, ...sidecars };
}
