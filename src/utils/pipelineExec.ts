/**
 * The pipeline tool's whole run as a function (#417), so the timeline tool
 * can render a clip's steps through it: resolve, check, scan, plan, probe,
 * render, then sidecars and the edit spec. The tool's handler wraps it.
 */
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { errorMessage, ScreencastError, type ImageContent } from "./errors.js";
import { DEFAULT_MAX_IMAGE_WIDTH, encodeInlineImages } from "./images.js";
import { hasFilter, requireFfmpeg } from "./ffmpeg.js";
import { runAuxJob, runEditJob, type ToolExtra } from "./jobs.js";
import { placeTrf, type AudioMeasurements, type PipelinePlan, type PipelineStep } from "./pipeline.js";
import { exportAnimation } from "./animExport.js";
import { sourceStamp, writeEditSpec } from "./editSpec.js";
import { packageVersion } from "./packageRoot.js";
import { TRANSCRIBE_SPAN } from "./captions.js";
import { type PipelineArgs, addChapters, checkSteps, makePlanner, prepareAssets, resolvePending, resolveRequest, resolveSecrets, scanIdle, verifySecrets, writeSidecars, type PipelineRequest } from "./pipelineRun.js";
import { firstPassArgs } from "./export.js";
import { evenTimes, previewSheetPath, renderContactSheet } from "./sheet.js";
import { runExtraExports } from "./extraExports.js";

/** The pipeline as a function (#417): the timeline tool renders clips with
 * their own steps through it. Throws on failure. */
export async function executePipeline(args: PipelineArgs, extra: ToolExtra): Promise<{ value: Record<string, unknown>; images?: ImageContent[] }> {
  const { ffmpeg } = requireFfmpeg();
  const dryRun = args.dryRun ?? false;
  const req = await resolveRequest(args);
  const checked = checkSteps(req.steps, req.input);
  const idle = await scanIdle(ffmpeg, req, extra.signal);
  const resolved = await resolveSecrets(req, dryRun, extra.signal);
  // A secrets redact that found nothing is dropped, so later steps move up:
  // the clicks follow their step, not its old position (#554).
  const clicks = followSteps(checked, req.steps, resolved);
  const steps = pickStabilizers(resolved);
  const work = mkdtempSync(join(tmpdir(), "screencast-pipeline-"));
  // Two-pass stats stay in the temporary folder (#428).
  if (req.encode) req.encode.passlog = join(work, "pass");
  try {
    const assets = await prepareAssets(steps, req, work, dryRun);
    // An export_gif tail renders to a temporary mp4 first; a dry run names it plainly.
    const target = req.gif ? (dryRun ? "<temporary stage1.mp4>" : join(work, "stage1.mp4")) : req.output;
    const measured = { idle, clicks, audio: {} as Record<number, AudioMeasurements>, subtitles: {} as Record<number, string> };
    // A vidstab step's motion file lives in the temporary folder, so it goes with it (#432).
    const basePlanner = makePlanner(steps, req, assets, measured, target);
    const planner = (chaptersFile?: string) => (dryRun ? basePlanner(chaptersFile) : placeTrf(basePlanner(chaptersFile), (i) => join(work, `s${i}_stabilize.trf`)));
    // A dry run skips the probes and reports them as measuredOnRun.
    const resolved = dryRun ? { plan: planner(), transcribed: false } : await resolvePending(ffmpeg, steps, req, planner, measured, work, extra);
    const { plan, chapters, markers } = req.chapters
      ? await addChapters(resolved.plan, planner, req, work, dryRun, extra.signal)
      : { plan: resolved.plan, chapters: [], markers: [] };
    req.warnings.push(...plan.warnings);
    const detects = plan.stabilize.flatMap((s) => (s.args ? [s.args] : []));
    const result = {
      ...(args.recipe && { recipe: args.recipe, expandedSteps: steps }),
      steps: plan.summary,
      ...(dryRun && plan.pending.length > 0 && { measuredOnRun: plan.pending.map((p) => `step ${p.step + 1}: ${p.kind}`) }),
      processes: (plan.gif ? 2 : 1) + detects.length + (plan.export?.twoPass ? 1 : 0),
      // Which stabilizer ran (#432).
      ...(plan.stabilize.length > 0 && { stabilize: [...new Set(plan.stabilize.map((s) => s.method))].join(", ") }),
      width: plan.width,
      height: plan.height,
      durationSec: plan.durationSec,
      ...(assets.fallbackFonts.length > 0 && { fallbackFonts: assets.fallbackFonts }),
      ...(chapters.length > 0 && { chapters }),
      ...(plan.export && { encode: plan.export.summary }),
      // How many secret regions a redact { secrets } scan covered (#576).
      ...(req.secretsFound !== undefined && { secretsFound: req.secretsFound }),
    };
    const warnings = () => (req.warnings.length > 0 ? { warnings: req.warnings } : {});
    if (dryRun) {
      return { value: { dryRun: true, ...result, ...(args.exports && { exports: args.exports.map((e) => e.op) }), ...warnings(), ffmpegArgs: plan.args } };
    }

    for (const f of plan.files) writeFileSync(f.path, f.content);
    const began = Date.now();
    // Every pass runs as a tracked job, each reporting its equal share of
    // the progress, the final encode last (#487), after the share a whisper
    // pass already reported (#494).
    const passes = detects.length + (plan.export?.twoPass ? 1 : 0) + 1;
    const base = resolved.transcribed ? TRANSCRIBE_SPAN : 0;
    let pass = 0;
    const span = (): [number, number] => [base + ((1 - base) * pass) / passes, base + ((1 - base) * ++pass) / passes];
    // vidstab's first pass (#432): measure the motion each stabilize step corrects, in step order.
    for (const d of detects) await runAuxJob(d, { durationSec: req.src.durationSec, inputDurationSec: req.info.durationSec, extra, span: span() });
    // A size target with two passes: the first only measures (#428).
    if (plan.export?.twoPass) await runAuxJob(firstPassArgs(plan.args, target), { durationSec: plan.durationSec, inputDurationSec: req.info.durationSec, extra, span: span() });
    // The timeout follows the input ffmpeg decodes, not the (maybe sped-up) output (#237).
    await runEditJob(plan.args, { output: target, durationSec: plan.durationSec, inputDurationSec: req.info.durationSec, extra, span: span() });
    if (req.preview) {
      const [value, images] = await previewResult(req, plan, result, warnings(), Date.now() - began, extra.signal);
      return { value, ...(images && { images }) };
    }
    if (plan.gif) {
      const animation = await exportAnimation(target, req.output, plan.gif, extra);
      // More deliverables from the same master before it goes with the work folder (#562).
      const outputs = args.exports ? await runExtraExports(target, args.exports, extra) : undefined;
      const spec = saveSpec(req);
      return { value: { outputPath: req.output, ...result, ...warnings(), animation, ...(outputs && { outputs }), ...spec } };
    }
    // redact { secrets, verify }: read the result between the scan's samples (#564).
    const residual = await verifySecrets(req.output, req.steps as ReadonlyArray<{ op: string; secrets?: unknown; verify?: boolean }>, extra.signal);
    if (residual && residual.length > 0) {
      req.warnings.push(`${residual.length} possible secret(s) are still readable in the output (see residual); add regions or raise the scan density.`);
    }
    // More deliverables from the finished mp4 (#562).
    const outputs = args.exports ? await runExtraExports(req.output, args.exports, extra) : undefined;
    const sidecars = writeSidecars(req, plan, resolved.transcript, markers);
    // Saved before the warnings are read, so a failed save is among them (#487).
    const spec = saveSpec(req);
    return { value: { outputPath: req.output, ...result, ...warnings(), ...(residual ? { residual } : {}), ...(outputs && { outputs }), ...sidecars, ...spec } };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Per-step values keyed by position in `before`, re-keyed by where the same
 * step object sits in `after` (a subset of it, in order). */
export function followSteps<T>(byIndex: Record<number, T>, before: readonly unknown[], after: readonly unknown[]): Record<number, T> {
  const out: Record<number, T> = {};
  for (const [k, v] of Object.entries(byIndex)) {
    const j = after.indexOf(before[Number(k)]);
    if (j >= 0) out[j] = v;
  }
  return out;
}

/** Choose each stabilize step's method (#432): vidstab when this ffmpeg has
 * both of its filters, else deshake; asking for vidstab without them fails. */
export function pickStabilizers(steps: PipelineStep[], has: (filter: string) => boolean = hasFilter): PipelineStep[] {
  let vidstab: boolean | undefined;
  return steps.map((s, i) => {
    if (s.op !== "enhance" || !s.stabilize || s.method === "deshake") return s;
    vidstab ??= has("vidstabdetect") && has("vidstabtransform");
    if (s.method === "vidstab" && !vidstab) {
      throw new ScreencastError(
        `step ${i + 1}: this ffmpeg has no vidstab filters (it needs libvidstab).`,
        "Leave method out to use deshake, or install a full ffmpeg build, e.g. `winget install Gyan.FFmpeg`.",
      );
    }
    return { ...s, method: vidstab ? ("vidstab" as const) : ("deshake" as const) };
  });
}

/** A preview's result (#430): the small render, how long it took, the
 * moments edits happen, and with frames: a contact sheet of them inline. */
async function previewResult(
  req: PipelineRequest,
  plan: PipelinePlan,
  result: Record<string, unknown>,
  warnings: Record<string, unknown>,
  renderMs: number,
  signal: AbortSignal,
): Promise<[Record<string, unknown>, ImageContent[]?]> {
  const range = req.preview?.range;
  const inRange = plan.marks.filter((m) => !range || (m.t >= range.start && m.t <= range.end));
  const base = { outputPath: req.output, preview: true, ...result, ...warnings, renderSec: Math.round(renderMs / 100) / 10, marks: inRange.slice(0, 50) };
  if (!req.preview?.frames) return [base];
  // Frames at the edit boundaries (deduplicated), else evenly spaced; on the preview's own clock.
  const shift = range?.start ?? 0;
  const length = range ? range.end - range.start : (plan.durationSec ?? 0);
  let times = [...new Set(inRange.map((m) => Math.round((m.t - shift) * 4) / 4))].filter((t) => t >= 0 && t < length);
  if (times.length > MAX_PREVIEW_FRAMES) times = times.filter((_, i) => i % Math.ceil(times.length / MAX_PREVIEW_FRAMES) === 0);
  if (times.length === 0) times = evenTimes(length, 6);
  const sheet = previewSheetPath(req.output);
  await renderContactSheet(req.output, times, sheet, { tileWidth: 320 }, signal);
  const { images } = await encodeInlineImages([sheet], DEFAULT_MAX_IMAGE_WIDTH, 1);
  return [{ ...base, sheetPath: sheet, frameTimes: times.map((t) => Math.round((t + shift) * 1000) / 1000) }, images];
}

const MAX_PREVIEW_FRAMES = 12;

/** The spec that made this output, for fromEdit (#340); best effort. It keeps
 * the steps as asked (secrets: true, not the regions a scan found), so a
 * re-render scans again instead of doubling. */
function saveSpec(req: PipelineRequest): { editSpecPath?: string } {
  try {
    return {
      editSpecPath: writeEditSpec(req.output, {
        serverVersion: packageVersion(),
        source: sourceStamp(req.input),
        steps: req.steps,
        ...(req.recipe && { recipe: req.recipe }),
        quality: req.quality,
        chapters: req.chapters,
        ...(req.encode && { encode: req.encode.spec }),
      }),
    };
  } catch (err) {
    req.warnings.push(`The edit spec was not saved beside the output: ${errorMessage(err)}`);
    return {};
  }
}
