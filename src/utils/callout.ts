/**
 * Timed annotations (#121): boxes, text labels, and arrows that appear over a
 * video between two timestamps. Boxes and text are drawbox / drawtext with an
 * `enable` window. ffmpeg cannot draw an arbitrary line, so an arrow is drawn
 * as an image (a shaft plus a triangular head, via geq), rotated to its angle,
 * and overlaid centred on the arrow's midpoint. Builders are pure.
 */
import { ScreencastError } from "./errors.js";
import { escapeFilterPath } from "./fonts.js";
import { enableExpr } from "./media.js";
import { type Quality } from "./targets.js";
import { encodeTail } from "./encode.js";
import { validateColor } from "./validate.js";
import { stillOutput } from "./paths.js";
import { z } from "zod";

interface Timed {
  /** Show from this second (default: start of video). */
  from?: number;
  /** Hide after this second (default: end of video). */
  to?: number;
  color?: string;
}
export interface BoxCallout extends Timed {
  type: "box";
  x: number;
  y: number;
  width: number;
  height: number;
  /** Outline thickness in px (default 4); ignored when fill is set. */
  thickness?: number;
  /** Fill the box instead of outlining it. */
  fill?: boolean;
}
export interface TextCallout extends Timed {
  type: "text";
  x: number;
  y: number;
  text: string;
  /** Font size in px (default 32). */
  size?: number;
  /** Draw a translucent dark panel behind the text (default true). */
  background?: boolean;
}
export interface ArrowCallout extends Timed {
  type: "arrow";
  /** Tail. */
  x1: number;
  y1: number;
  /** Head (the point the arrow points at). */
  x2: number;
  y2: number;
  /** Shaft thickness in px (default 8). */
  thickness?: number;
}
export type Callout = BoxCallout | TextCallout | ArrowCallout;

const nonNeg = (v: number, label: string) => {
  if (!Number.isFinite(v) || v < 0) throw new ScreencastError(`${label} must be a non-negative number.`);
  return Math.round(v);
};

function enable(c: Timed): string {
  const e = enableExpr(c.from, c.to);
  return e ? `:enable='${e}'` : "";
}

/** Geometry of an arrow image: its length, thickness, rotation (radians,
 * clockwise in screen coordinates), and centre. Pure. */
export function arrowGeometry(a: ArrowCallout): { length: number; thickness: number; angle: number; cx: number; cy: number } {
  const dx = a.x2 - a.x1;
  const dy = a.y2 - a.y1;
  const length = Math.round(Math.hypot(dx, dy));
  const thickness = Math.max(2, Math.round(a.thickness ?? 8));
  if (length < thickness * 3) throw new ScreencastError("An arrow must be at least three times as long as it is thick.");
  return { length, thickness, angle: Math.atan2(dy, dx), cx: (a.x1 + a.x2) / 2, cy: (a.y1 + a.y2) / 2 };
}

/** Render one arrow, already rotated, as a transparent PNG. Pure args. */
export function buildArrowImageArgs(a: ArrowCallout, output: string): string[] {
  const { length, thickness, angle } = arrowGeometry(a);
  const color = validateColor(a.color ?? "red");
  const head = thickness * 3;
  const ang = angle.toFixed(6);
  // Opaque where: the shaft (|y - mid| < t/2 before the head), or inside the
  // triangular head (|y - mid| < remaining length / 2).
  const alpha = `if(lt(X,W-H),if(lt(abs(Y-H/2),${thickness}/2),255,0),if(lt(abs(Y-H/2),(W-X)/2),255,0))`;
  return [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${length}x${head}`,
    "-vf", `format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alpha}',rotate=a=${ang}:ow=rotw(${ang}):oh=roth(${ang}):c=none`,
    "-frames:v", "1",
    ...stillOutput(output),
  ];
}

export interface CalloutAssets {
  fontFile: string;
  /** Per item: a font replacing fontFile for that text callout (a system
   * fallback for characters Inter lacks, #231), else null. */
  fontFiles?: Array<string | null>;
  /** Per item: the text file for a text callout, else null. */
  textFiles: Array<string | null>;
  /** Per item: the rendered arrow PNG for an arrow callout, else null. */
  arrowFiles: Array<string | null>;
}

/** Filter steps that draw every callout over the stream labelled `input`
 * (later items on top). Arrow images become extra inputs numbered from
 * `firstInput`; labels are prefixed with `tag`. Shared by callout and
 * pipeline. Pure. */
export function calloutSteps(
  items: Callout[],
  assets: CalloutAssets,
  input: string,
  firstInput: number,
  tag: string,
): { steps: string[]; out: string; extraInputs: string[]; inputs: number } {
  if (items.length === 0) throw new ScreencastError("Give at least one callout.");
  const extraInputs: string[] = [];
  let inputs = 0;
  const steps: string[] = [];
  let cur = input;
  items.forEach((c, i) => {
    const out = `[${tag}c${i}]`;
    if (c.type === "box") {
      const color = validateColor(c.color ?? "red");
      const t = c.fill ? "fill" : String(Math.max(1, Math.round(c.thickness ?? 4)));
      steps.push(
        `${cur}drawbox=x=${nonNeg(c.x, "x")}:y=${nonNeg(c.y, "y")}:w=${nonNeg(c.width, "width")}:h=${nonNeg(c.height, "height")}` +
          `:color=${color}:t=${t}${enable(c)}${out}`,
      );
    } else if (c.type === "text") {
      const file = assets.textFiles[i];
      if (!file) throw new ScreencastError("Internal: missing text file for a text callout.");
      const color = validateColor(c.color ?? "white");
      const size = Math.max(8, Math.round(c.size ?? 32));
      const panel = c.background === false ? "" : `:box=1:boxcolor=black@0.6:boxborderw=${Math.round(size / 3)}`;
      steps.push(
        `${cur}drawtext=fontfile=${escapeFilterPath(assets.fontFiles?.[i] ?? assets.fontFile)}:textfile=${escapeFilterPath(file)}:expansion=none` +
          `:x=${nonNeg(c.x, "x")}:y=${nonNeg(c.y, "y")}:fontsize=${size}:fontcolor=${color}${panel}${enable(c)}${out}`,
      );
    } else {
      const file = assets.arrowFiles[i];
      if (!file) throw new ScreencastError("Internal: missing image for an arrow callout.");
      const { cx, cy } = arrowGeometry(c);
      const n = firstInput + inputs++;
      // One frame, not -loop 1: overlay repeats an ended input's last frame,
      // so the PNG is decoded once instead of once per video frame (#498).
      extraInputs.push("-i", file);
      steps.push(`${cur}[${n}:v]overlay=x=${cx.toFixed(1)}-w/2:y=${cy.toFixed(1)}-h/2${enable(c)}${out}`);
    }
    cur = out;
  });
  return { steps, out: cur, extraInputs, inputs };
}

/** Draw every callout in order (later items on top). With `still`, the input
 * is one image: from/to are ignored and one image is written (#319). Pure. */
export function buildCalloutArgs(
  input: string,
  output: string,
  items: Callout[],
  assets: CalloutAssets,
  quality: Quality = "standard",
  still = false,
): string[] {
  const drawn = still ? items.map(({ from: _f, to: _t, ...c }) => c as Callout) : items;
  const { steps, out, extraInputs } = calloutSteps(drawn, assets, "[0:v]", 1, "");
  if (still) {
    return ["-y", "-i", input, ...extraInputs, "-filter_complex", steps.join(";"), "-map", out, "-frames:v", "1", ...stillOutput(output)];
  }
  return [
    "-y", "-i", input, ...extraInputs,
    "-filter_complex", steps.join(";"),
    "-map", out, "-map", "0:a?",
    ...encodeTail({ quality, audio: "copy" }),
    output,
  ];
}

const timing = {
  from: z.number().nonnegative().optional(),
  to: z.number().positive().optional(),
  color: z.string().optional(),
};

/** Explicit font for drawn text (#231); shared with pipeline and title_card. */
export const fontFileSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Font: .ttf/.otf/.ttc path or C:\\Windows\\Fonts name. Default: bundled Inter, plus a system font for CJK, emoji, Arabic.",
  );

/** One callout; shared with pipeline. */
export const calloutItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("box"),
    x: z.number(),
    y: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
    thickness: z.number().positive().optional().describe("Outline px (default 4)."),
    fill: z.boolean().optional().describe("Fill instead of outline."),
    ...timing,
  }),
  z.object({
    type: z.literal("text"),
    x: z.number(),
    y: z.number(),
    text: z.string().min(1),
    size: z.number().positive().optional().describe("Font size px (default 32)."),
    background: z.boolean().optional().describe("Dark panel behind the text (default true)."),
    ...timing,
  }),
  z.object({
    type: z.literal("arrow"),
    x1: z.number(),
    y1: z.number(),
    x2: z.number().describe("Head (x2,y2) is the point the arrow points at."),
    y2: z.number(),
    thickness: z.number().positive().optional().describe("Shaft px (default 8)."),
    ...timing,
  }),
]);
