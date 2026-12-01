/**
 * Polish recipes for pipeline (#244): "turn this raw recording into something
 * shareable" as one call. A recipe is only a list of pipeline steps, expanded
 * here so a dry run shows exactly what will run and the caller can override
 * any step. Steps that need something the input lacks (an event log with
 * clicks for zoom, audio for loudness and captions, whisper for a transcript)
 * are left out with a note rather than failing. Pure.
 */
import { ScreencastError } from "./errors.js";
import type { PipelineStepInput } from "./pipelineStep.js";

export const RECIPES = ["pr_demo", "tutorial", "social_reel"] as const;
export type Recipe = (typeof RECIPES)[number];

/** The largest GIF pr_demo aims for: GitHub shows inline images up to 10 MB. */
export const PR_DEMO_MAX_BYTES = 10_000_000;

export interface RecipeContext {
  hasAudio: boolean;
  /** The input has an event log with at least one click. */
  hasClicks: boolean;
  /** Why captions cannot be transcribed (no whisper filter or model), or null when they can. */
  transcribeBlocker: string | null;
}

const EXPORTS = new Set<PipelineStepInput["op"]>(["export_preset", "export_gif"]);

/** The steps a recipe stands for, given what the input has, plus notes on
 * anything left out. Pure. */
export function recipeSteps(recipe: Recipe, ctx: RecipeContext): { steps: PipelineStepInput[]; notes: string[] } {
  const notes: string[] = [];
  const steps: PipelineStepInput[] = [{ op: "cut_idle" }];
  if (ctx.hasClicks) steps.push({ op: "zoom", follow: "clicks" });
  else notes.push("zoom left out: no event log with clicks (record with start_recording events: true).");
  const captions = (style: "clean" | "pop") => {
    if (!ctx.hasAudio) return;
    if (ctx.transcribeBlocker) notes.push(`captions left out: ${ctx.transcribeBlocker}`);
    else steps.push({ op: "burn_subtitles", transcribe: true, style });
  };
  if (!ctx.hasAudio && recipe !== "pr_demo") notes.push("audio and captions left out: the input has no audio.");
  switch (recipe) {
    case "pr_demo":
      steps.push({ op: "export_gif", maxBytes: PR_DEMO_MAX_BYTES });
      break;
    case "tutorial":
      if (ctx.hasAudio) steps.push({ op: "audio", denoise: "light", normalize: "youtube" });
      captions("clean");
      steps.push({ op: "export_preset", platform: "youtube" });
      break;
    case "social_reel":
      if (ctx.hasAudio) steps.push({ op: "audio", normalize: "youtube" });
      // Captions go on the vertical canvas, so they sit in the bar under the footage.
      steps.push({ op: "reframe", aspect: "9:16" });
      // Word-by-word captions, as short-form viewers expect (#424).
      captions("pop");
      steps.push({ op: "export_preset", platform: "instagram_reel" });
      break;
    default:
      throw new ScreencastError(`Unknown recipe "${String(recipe)}".`);
  }
  return { steps, notes };
}

/** Caller steps whose pixels and times are the source's (#251): they go ahead
 * of the recipe's steps (after any trim), before a cut_idle closes gaps or a
 * zoom or reframe moves the content. A redact or cursor after a zoom is
 * refused by planPipeline, and after a cut or reframe would miss its target. */
const SOURCE_OPS = new Set<PipelineStepInput["op"]>(["redact", "crop", "cursor"]);

/** Lay caller steps over a recipe's: a step replaces the recipe's step with
 * the same op (any export replaces the recipe's export); a trim goes first,
 * then redact, crop and cursor (in source coordinates and time); the rest go
 * before the recipe's export, in order, with music last. A title_card step
 * adds an intro or outro to any recipe. Pure. */
export function applyOverrides(base: PipelineStepInput[], overrides: PipelineStepInput[]): PipelineStepInput[] {
  const out = [...base];
  const tail = out.at(-1) && EXPORTS.has(out.at(-1)!.op) ? out.pop()! : null;
  let exportStep = tail;
  const recipeLen = out.length;
  const replaced = new Set<number>();
  const trims: PipelineStepInput[] = [];
  const front: PipelineStepInput[] = [];
  for (const o of overrides) {
    if (EXPORTS.has(o.op)) {
      exportStep = o;
      continue;
    }
    const i = out.findIndex((s, j) => j < recipeLen && !replaced.has(j) && s.op === o.op);
    // A trim goes first, so its times are the source's (as contact_sheet shows them).
    if (i === -1 && o.op === "trim") trims.push(o);
    else if (i === -1 && SOURCE_OPS.has(o.op)) front.push(o);
    else if (i === -1) out.push(o);
    else {
      out[i] = o;
      replaced.add(i);
    }
  }
  // Music lays over the whole result, so it goes after any title card (#367).
  const music = out.filter((s) => s.op === "music");
  const rest = out.filter((s) => s.op !== "music");
  return [...trims, ...front, ...rest, ...music, ...(exportStep ? [exportStep] : [])];
}
