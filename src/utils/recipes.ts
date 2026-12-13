/**
 * Polish recipes for pipeline (#244): "turn this raw recording into something
 * shareable" as one call. A recipe is only a list of pipeline steps, expanded
 * here so a dry run shows exactly what will run and the caller can override
 * any step. Steps that need something the input lacks (an event log with
 * clicks for zoom, audio for loudness and captions, whisper for a transcript)
 * are left out with a note rather than failing. Pure.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { errorMessage, ScreencastError } from "./errors.js";
import { pipelineStepSchema, type PipelineStepInput } from "./pipelineStep.js";
import { homeRoot } from "./paths.js";
import { parseJsonText } from "./jsonText.js";
import { droppedFields, unknownFieldsMessage } from "./unknownFields.js";

export const RECIPES = ["pr_demo", "tutorial", "social_reel"] as const;
type Recipe = (typeof RECIPES)[number];

export function isBuiltinRecipe(name: string): name is Recipe {
  return (RECIPES as readonly string[]).includes(name);
}

/** A team's own recipe (#496): SCREENCAST_HOME/recipes/<name>.json holding
 * { "description": "...", "steps": [ ...pipeline steps ] }. Its steps are
 * checked against the pipeline's step schema when it is loaded. */
interface SavedRecipe {
  name: string;
  description?: string;
  steps: PipelineStepInput[];
  path: string;
}

/** The recipe file format this server reads (#556). */
export const RECIPE_VERSION = 1;

const savedRecipeSchema = z.object({
  /** The recipe format; a higher one is refused rather than half-read. */
  version: z.number().int().positive().optional(),
  description: z.string().max(500).optional(),
  steps: z.array(pipelineStepSchema).min(1).max(100),
});

/** A recipe file's name, without .json: letters, digits, _ and -. */
const RECIPE_NAME = /^[A-Za-z0-9][\w-]{0,63}$/;

/** Where saved recipes live. */
export function recipesDir(root: string = homeRoot()): string {
  return join(root, "recipes");
}

/**
 * The saved recipes, by name, and what was wrong with any file that was
 * skipped (bad JSON, a step the schema refuses, or a built-in's name, since
 * built-ins win a clash). Read on each call, so an edited file applies at
 * once.
 */
export function loadSavedRecipes(dir: string = recipesDir()): { recipes: Map<string, SavedRecipe>; problems: string[] } {
  const recipes = new Map<string, SavedRecipe>();
  const problems: string[] = [];
  if (!existsSync(dir)) return { recipes, problems };
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json")).sort();
  } catch (err) {
    return { recipes, problems: [`${dir}: ${errorMessage(err)}`] };
  }
  for (const file of names) {
    const name = basename(file, file.slice(-5));
    const path = join(dir, file);
    if (!RECIPE_NAME.test(name)) {
      problems.push(`${file}: a recipe name is letters, digits, _ and - only.`);
      continue;
    }
    if (isBuiltinRecipe(name)) {
      problems.push(`${file}: "${name}" is a built-in recipe, which wins; rename the file.`);
      continue;
    }
    try {
      const raw = parseJsonText(readFileSync(path, "utf8"));
      const parsed = savedRecipeSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        problems.push(`${file}: ${issue ? `${issue.path.join(".") || "(file)"}: ${issue.message}` : "not a recipe"}`);
        continue;
      }
      if ((parsed.data.version ?? 1) > RECIPE_VERSION) {
        problems.push(`${file}: recipe version ${parsed.data.version} is newer than this screencast-mcp reads (${RECIPE_VERSION}); update screencast-mcp.`);
        continue;
      }
      // An unknown field would be dropped and the recipe render differently (#556).
      const unknown = droppedFields(raw, parsed.data);
      if (unknown.length > 0) {
        problems.push(`${file}: ${unknownFieldsMessage("the recipe", unknown)}`);
        continue;
      }
      recipes.set(name, { name, ...(parsed.data.description ? { description: parsed.data.description } : {}), steps: parsed.data.steps, path });
    } catch (err) {
      problems.push(`${file}: ${errorMessage(err)}`);
    }
  }
  return { recipes, problems };
}

/** A saved recipe by name, or a ScreencastError listing what there is. */
export function savedRecipe(name: string, dir: string = recipesDir()): SavedRecipe {
  const { recipes, problems } = loadSavedRecipes(dir);
  const found = recipes.get(name);
  if (found) return found;
  const bad = problems.find((p) => p.startsWith(`${name}.json:`));
  throw new ScreencastError(
    bad ? `Recipe "${name}" could not be used: ${bad}` : `Unknown recipe "${name}".`,
    `Built-in: ${RECIPES.join(", ")}.` + (recipes.size > 0 ? ` Saved: ${[...recipes.keys()].join(", ")}.` : ` Save your own as ${join(dir, "<name>.json")}.`),
  );
}

/** The largest GIF pr_demo aims for: GitHub shows inline images up to 10 MB. */
export const PR_DEMO_MAX_BYTES = 10_000_000;

interface RecipeContext {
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
 * then redact, crop, cursor and an overlay that avoids clicks (in source coordinates and time); the rest go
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
    // An overlay that avoids clicks reads the source's clicks and pixels too (#435, #619).
    else if (i === -1 && (SOURCE_OPS.has(o.op) || (o.op === "overlay" && o.layers.some((l) => (l as { avoid?: boolean }).avoid)))) front.push(o);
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
