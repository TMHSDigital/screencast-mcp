/**
 * Re-renderable edits (#340). Each pipeline run writes the spec that made its
 * output, `<output>.edit.json`: the source (with its size and mtime, to tell
 * if it changed), the expanded steps, and the options. pipeline { fromEdit }
 * renders it again from the source, with any steps given replacing the
 * same-op steps, so a tweak never re-encodes an already encoded result, and
 * anyone can see which trims and redactions a clip went through.
 */
import { exportSchema, type ExportSpec } from "./export.js";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { pipelineStepSchema, type PipelineStepInput } from "./pipelineStep.js";
import { stepEffect } from "./stepEffects.js";
import { sidecarPath } from "./sidecars.js";
import { parseJsonText } from "./jsonText.js";
import { droppedFields, unknownFieldsMessage } from "./unknownFields.js";

export const EDIT_SPEC_VERSION = 1;

interface EditSpec {
  version: number;
  tool: "pipeline";
  /** The server version that wrote it. */
  serverVersion: string;
  createdAt: string;
  source: { path: string; size: number; mtimeMs: number };
  output: string;
  /** Steps after a recipe was expanded and overrides applied. */
  steps: PipelineStepInput[];
  recipe?: string;
  quality?: "draft" | "standard" | "high";
  chapters?: boolean;
  /** Codec, rate control and container (#428). */
  encode?: ExportSpec;
}

/** Where an output's spec lives. Pure. */
export function editSpecPath(output: string): string {
  return sidecarPath(output, "edit.json");
}

/** What a spec carries into a render: checked with the same schemas as a
 * pipeline call's own arguments, since a spec file can come from anywhere. */
const specFieldsSchema = z.object({
  steps: z.array(pipelineStepSchema),
  recipe: z.string().optional(),
  quality: z.enum(["draft", "standard", "high"]).optional(),
  chapters: z.boolean().optional(),
  encode: exportSchema.optional(),
});

/** Parse and check a spec file's text. Pure. */
export function parseEditSpec(text: string, path = "the edit spec"): EditSpec {
  let raw: unknown;
  try {
    raw = parseJsonText(text);
  } catch {
    throw new ScreencastError(`${path} is not valid JSON.`);
  }
  const s = raw as Partial<EditSpec>;
  if (s?.tool !== "pipeline" || typeof s.version !== "number" || !Array.isArray(s.steps) || typeof s.source?.path !== "string") {
    throw new ScreencastError(`${path} is not a pipeline edit spec.`);
  }
  if (s.version > EDIT_SPEC_VERSION) {
    throw new ScreencastError(`${path} was written by a newer version (spec ${s.version}).`, "Update screencast-mcp to re-render it.");
  }
  const fields = specFieldsSchema.safeParse({ steps: s.steps, recipe: s.recipe, quality: s.quality, chapters: s.chapters, encode: s.encode });
  if (!fields.success) {
    const issue = fields.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "its fields";
    throw new ScreencastError(`${path} has an invalid ${where}: ${issue?.message ?? "not valid"}.`, "Fix or re-create the spec; its values are checked like a pipeline call's.");
  }
  // A field the schema would drop changes the render silently (#556).
  const unknown = droppedFields({ steps: s.steps, encode: s.encode }, { steps: fields.data.steps, encode: fields.data.encode });
  if (unknown.length > 0) throw new ScreencastError(unknownFieldsMessage(path, unknown));
  return { ...(s as EditSpec), ...fields.data };
}

export function readEditSpec(path: string): EditSpec {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ScreencastError(`Edit spec not found: ${path}`);
  }
  return parseEditSpec(text, path);
}

/** The source's identity now, for a spec. */
export function sourceStamp(path: string): EditSpec["source"] {
  const st = statSync(path);
  return { path, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

/** Why the spec's source cannot be used any more, or null. */
export function sourceChange(spec: EditSpec): string | null {
  let now: EditSpec["source"];
  try {
    now = sourceStamp(spec.source.path);
  } catch {
    return `its source ${spec.source.path} is gone`;
  }
  if (now.size !== spec.source.size || now.mtimeMs !== spec.source.mtimeMs) return `its source ${spec.source.path} changed since`;
  return null;
}

export function writeEditSpec(output: string, spec: Omit<EditSpec, "version" | "tool" | "createdAt" | "output">): string {
  const path = editSpecPath(output);
  const full: EditSpec = { version: EDIT_SPEC_VERSION, tool: "pipeline", createdAt: new Date().toISOString(), output, ...spec };
  writeFileSync(path, JSON.stringify(full, null, 2) + "\n");
  return path;
}

/** How a spec is applied to a different source (#403): every step as it is,
 * or only the "house style" (steps not tied to a moment or a spot of the
 * first take). */
export const RETARGET_MODES = ["all", "style"] as const;
export type RetargetMode = (typeof RETARGET_MODES)[number];

/** Steps tied to moments or pixels of the take they were made for. */
function timeBound(s: PipelineStepInput): boolean {
  switch (s.op) {
    case "trim":
    case "cut":
    case "callout":
    case "freeze":
    case "narrate":
    case "reverse":
    case "text":
      return true;
    case "redact":
      return (s.regions?.length ?? 0) > 0;
    case "zoom":
      return s.follow !== "clicks";
    case "speed":
      return s.segments !== undefined;
    case "fade":
      return s.at !== undefined;
    default:
      return false;
  }
}


/** The spec's steps for a new source: all of them, checked against its
 * length and size, or the style ones only. Pure. */
export function retargetSteps(
  steps: readonly PipelineStepInput[],
  mode: RetargetMode,
  src: { durationSec: number | null; width: number; height: number },
): { steps: PipelineStepInput[]; warnings: string[] } {
  if (mode === "style") {
    const dropped = steps.filter(timeBound).map((s) => s.op);
    const kept = steps.filter((s) => !timeBound(s));
    const warnings = dropped.length > 0 ? [`retarget style left out the steps tied to the first take: ${[...new Set(dropped)].join(", ")}.`] : [];
    return { steps: kept, warnings };
  }
  // Check the numbers that still refer to the source: times until the clock
  // changes, rectangles until the frame does.
  let clock = true;
  let frame = true;
  steps.forEach((s, i) => {
    const at = `step ${i + 1} (${s.op})`;
    // Overlay layers may hang off the frame (a slide-in starts outside it),
    // and kenBurns crops are in the layer image's own pixels, so neither is a
    // box in the source frame (#487).
    const boxes = s.op !== "overlay";
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      const dur = src.durationSec;
      if (clock && dur !== null) {
        for (const k of ["start", "end", "at"]) {
          const t = o[k];
          if (typeof t === "number" && t > dur + 0.05) {
            throw new ScreencastError(`${at} uses ${k} ${t}s, past the end of the new source (${dur}s).`, "Fix that step (pass it in steps to replace it), or use retarget: \"style\".");
          }
        }
      }
      if (frame && boxes && [o.x, o.y, o.width, o.height].every((n) => typeof n === "number")) {
        const x = o.x as number, y = o.y as number, w = o.width as number, h = o.height as number;
        if (x + w > src.width || y + h > src.height) {
          throw new ScreencastError(`${at} has a ${w}x${h} box at ${x},${y}, outside the new source's ${src.width}x${src.height} frame.`, "Fix that step (pass it in steps to replace it), or use retarget: \"style\".");
        }
      }
      Object.values(o).forEach(walk);
    };
    walk(s);
    // After a step that moves time or pixels, a step's numbers no longer
    // refer to the source's seconds or pixels (#479). Trims and cuts only
    // shorten, so a later time still has to fit the source.
    const effect = stepEffect(s);
    if (effect.clock === "other") clock = false;
    if (effect.frame !== "none") frame = false;
  });
  const warnings = steps.some(timeBound) ? ["retarget copied the steps' times and positions as they are; check that they fit the new take."] : [];
  return { steps: [...steps], warnings };
}
