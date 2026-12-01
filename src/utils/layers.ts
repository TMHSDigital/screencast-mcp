/**
 * Overlay layers (#422): images and videos composited over the footage in
 * one pass, each placed statically or animated by keyframes (x, y, width,
 * opacity, eased), with enter/exit animations (fade, slide, pop), opacity,
 * blend modes, and a Ken Burns pan/zoom for stills. The planner gets each
 * layer's native size (probed by the caller), so slides and pops know how far
 * to move. Pure builders.
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { sumExpr } from "./expr.js";
import { CIRCLE_MASK } from "./media.js";

export const LAYER_ANIMS = ["fade", "slide_left", "slide_right", "slide_up", "slide_down", "pop"] as const;
export const EASES = ["linear", "in", "out", "inOut"] as const;
export const BLENDS = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "difference"] as const;
export const MAX_LAYERS = 8;

type Ease = (typeof EASES)[number];
type Anim = (typeof LAYER_ANIMS)[number];

const rect = z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() });

export const layerSchema = z.object({
  file: z.string().min(1),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  shape: z.enum(["rect", "circle"]).optional(),
  opacity: z.number().min(0).max(1).optional(),
  blend: z.enum(BLENDS).optional(),
  start: z.number().nonnegative().optional(),
  end: z.number().positive().optional(),
  enter: z.enum(LAYER_ANIMS).optional(),
  exit: z.enum(LAYER_ANIMS).optional(),
  transition: z.number().positive().max(5).optional(),
  keyframes: z
    .array(
      z.object({
        t: z.number().nonnegative(),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().int().positive().optional(),
        opacity: z.number().min(0).max(1).optional(),
        ease: z.enum(EASES).optional(),
      }),
    )
    .min(1)
    .max(50)
    .optional()
    .describe("Times on the video's clock; values ease from the keyframe before."),
  kenBurns: z.object({ from: rect, to: rect }).optional().describe("Still images: pan/zoom between two crops of it."),
  loop: z.boolean().optional(),
});

export type Layer = z.infer<typeof layerSchema>;

export interface LayerMedia {
  /** Native pixel size of the file. */
  width: number;
  height: number;
  /** A still image (looped into a stream), not a video. */
  still: boolean;
}

const n = (v: number) => Number(v.toFixed(4)).toString();

export const isStillPath = (p: string) => /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(p);

/** An easing of s in [0, 1] as an ffmpeg expression. */
export function easeExpr(ease: Ease, s: string): string {
  switch (ease) {
    case "linear":
      return s;
    case "in":
      return `${s}*${s}`;
    case "out":
      return `${s}*(2-${s})`;
    default:
      return `${s}*${s}*(3-2*${s})`;
  }
}

/**
 * A property's value over time `t` from keyframes: the first value, then
 * each change eased across the gap from the keyframe before. Grouped sums,
 * so many keyframes parse.
 */
export function keyframeExpr(points: Array<{ t: number; v: number; ease?: Ease }>, t = "t"): string {
  const p = [...points].sort((a, b) => a.t - b.t);
  const terms = [n(p[0]!.v)];
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1]!;
    const b = p[i]!;
    if (a.v === b.v) continue;
    const span = Math.max(0.001, b.t - a.t);
    const s = `clip((${t}-${n(a.t)})/${n(span)},0,1)`;
    terms.push(`(${n(b.v - a.v)})*(${easeExpr(b.ease ?? "inOut", s)})`);
  }
  return sumExpr(terms);
}

type Prop = "x" | "y" | "width" | "opacity";

/** Keyframe points for one property, with the static value (if any) held
 * from the layer's start until the first keyframe that sets it. */
function track(l: Layer, prop: Prop, start: number, fallback: number | undefined): Array<{ t: number; v: number; ease?: Ease }> | null {
  const pts = (l.keyframes ?? []).filter((k) => k[prop] !== undefined).map((k) => ({ t: k.t, v: k[prop]!, ...(k.ease && { ease: k.ease }) }));
  if (pts.length === 0) return null;
  const base = prop === "opacity" ? l.opacity : prop === "width" ? l.width : l[prop];
  const first = Math.min(...pts.map((p) => p.t));
  const hold = base ?? fallback;
  if (hold !== undefined && first > start) pts.unshift({ t: start, v: hold });
  return pts;
}

const BLEND_EXPR: Record<Exclude<(typeof BLENDS)[number], "normal">, string> = {
  multiply: "A*B/255",
  screen: "255-(255-A)*(255-B)/255",
  overlay: "if(lt(A,128),2*A*B/255,255-2*(255-A)*(255-B)/255)",
  darken: "min(A,B)",
  lighten: "max(A,B)",
  difference: "abs(A-B)",
};

/** The size a layer is drawn at, before any animation: width/height as
 * given (the other side kept in proportion), else the Ken Burns crop's
 * aspect at the native width, else native. */
export function layerSize(l: Layer, m: LayerMedia): { w: number; h: number } {
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  const aspect = l.kenBurns ? l.kenBurns.from.width / l.kenBurns.from.height : m.width / m.height;
  if (l.width && l.height) return { w: even(l.width), h: even(l.height) };
  if (l.width) return { w: even(l.width), h: even(l.width / aspect) };
  if (l.height) return { w: even(l.height * aspect), h: even(l.height) };
  if (l.kenBurns) return { w: even(Math.min(m.width, 1920)), h: even(Math.min(m.width, 1920) / aspect) };
  return { w: even(m.width), h: even(m.height) };
}

export interface LayerPlan {
  /** Inputs to add: args for `-i` (with -loop for stills). */
  inputs: string[];
  /** Filter-graph steps; the last ends at `out`. */
  steps: string[];
  out: string;
  summary: string;
}

/**
 * The steps that lay `layers` over `cur` (a W x H stream `dur` seconds
 * long), reading layer k from input `firstInput + k`.
 */
export function layerSteps(
  layers: readonly Layer[],
  media: readonly LayerMedia[],
  frame: { width: number; height: number; fps: number },
  dur: number | null,
  cur: string,
  firstInput: number,
  tag: string,
): LayerPlan {
  if (layers.length === 0) throw new ScreencastError("overlay needs at least one layer.");
  if (layers.length > MAX_LAYERS) throw new ScreencastError(`At most ${MAX_LAYERS} layers per overlay step.`);
  const inputs: string[] = [];
  const steps: string[] = [];
  let base = cur;
  const did: string[] = [];
  layers.forEach((l, k) => {
    const m = media[k];
    if (!m) throw new ScreencastError(`Internal: missing size for layer ${k + 1}.`);
    const start = l.start ?? 0;
    const end = l.end ?? dur ?? undefined;
    if (end !== undefined && !(end > start)) throw new ScreencastError(`layer ${k + 1}: end must be after start.`);
    if (l.kenBurns && !m.still) throw new ScreencastError(`layer ${k + 1}: kenBurns is for still images.`);
    const animated = !!(l.keyframes || l.enter || l.exit);
    const blend = l.blend ?? "normal";
    if (blend !== "normal" && (animated || l.shape === "circle")) {
      throw new ScreencastError(`layer ${k + 1}: blend modes work on a still, rectangular layer (no keyframes, enter/exit or circle).`);
    }
    const length = (end ?? start + 10) - start;
    const input = firstInput + k;
    if (m.still) inputs.push("-loop", "1", "-framerate", n(frame.fps), "-t", n(end ?? start + 3600), "-i", l.file);
    else inputs.push(...(l.loop ? ["-stream_loop", "-1"] : []), "-i", l.file);
    const { w, h } = layerSize(l, m);
    const d = Math.min(l.transition ?? 0.4, length / 2);
    const lt = `${tag}l${k}`;
    const chain: string[] = [];
    if (l.kenBurns) {
      const { from, to } = l.kenBurns;
      for (const r of [from, to]) {
        if (r.x + r.width > m.width + 0.5 || r.y + r.height > m.height + 0.5) {
          throw new ScreencastError(`layer ${k + 1}: kenBurns crop ${r.width}x${r.height}+${r.x}+${r.y} is outside the ${m.width}x${m.height} image.`);
        }
      }
      // zoompan over input time `it` (from 0; it restamps frames, so the
      // shift onto the video's clock comes after it).
      const s = `clip(it/${n(length)},0,1)`;
      const e = easeExpr("inOut", s);
      const lerp = (a: number, b: number) => `(${n(a)}+(${n(b - a)})*${e})`;
      chain.push(
        `scale=${m.width * 2}:${m.height * 2}`,
        `zoompan=z='${n(m.width)}/${lerp(from.width, to.width)}':x='2*${lerp(from.x, to.x)}':y='2*${lerp(from.y, to.y)}':d=1:s=${w}x${h}:fps=${n(frame.fps)}`,
      );
    }
    chain.push(`setpts=PTS-STARTPTS+${n(start)}/TB`);
    // Width over time (keyframes, and a pop's scale-in/out), else a fixed size.
    const widthTrack = track(l, "width", start, w);
    let widthExpr = widthTrack ? keyframeExpr(widthTrack) : n(w);
    const pop = (s: string) => `(0.5+0.5*(1+2.70158*pow(${s}-1,3)+1.70158*pow(${s}-1,2)))`;
    const inS = `clip((t-${n(start)})/${n(d)},0,1)`;
    const outS = end !== undefined ? `clip((${n(end)}-t)/${n(d)},0,1)` : "1";
    if (l.enter === "pop") widthExpr = `(${widthExpr})*${pop(inS)}`;
    if (l.exit === "pop") widthExpr = `(${widthExpr})*${pop(outS)}`;
    const dynamicWidth = widthTrack !== null || l.enter === "pop" || l.exit === "pop";
    if (!l.kenBurns) {
      chain.push(dynamicWidth ? `scale=w='max(2,trunc((${widthExpr})/2)*2)':h=-2:eval=frame` : `scale=${w}:${h}`);
    } else if (dynamicWidth) chain.push(`scale=w='max(2,trunc((${widthExpr})/2)*2)':h=-2:eval=frame`);
    if (l.shape === "circle") chain.push(CIRCLE_MASK);
    chain.push("format=rgba");
    const opTrack = track(l, "opacity", start, 1);
    if (opTrack) chain.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(${keyframeExpr(opTrack, "T")},0,1)'`);
    else if (l.opacity !== undefined && l.opacity < 1) chain.push(`colorchannelmixer=aa=${n(l.opacity)}`);
    if (l.enter === "fade") chain.push(`fade=t=in:st=${n(start)}:d=${n(d)}:alpha=1`);
    if (l.exit === "fade" && end !== undefined) chain.push(`fade=t=out:st=${n(end - d)}:d=${n(d)}:alpha=1`);
    steps.push(`[${input}:v]${chain.join(",")}[${lt}]`);

    // Position: keyframes or static, then slides; a pop stays centred.
    const xt = track(l, "x", start, l.x ?? 0);
    const yt = track(l, "y", start, l.y ?? 0);
    let x = xt ? keyframeExpr(xt) : n(l.x ?? 0);
    let y = yt ? keyframeExpr(yt) : n(l.y ?? 0);
    const centre = (axis: string, size: number) => (dynamicWidth && !widthTrack ? `+(${n(size)}-${axis})/2` : "");
    x = `${x}${centre("w", w)}`;
    y = `${y}${centre("h", h)}`;
    const slide = (a: Anim | undefined, s: string) => {
      const p = `(1-${easeExpr("out", s)})`;
      if (a === "slide_left") x = `${x}-(${x}+w)*${p}`;
      if (a === "slide_right") x = `${x}+(W-(${x}))*${p}`;
      if (a === "slide_up") y = `${y}-(${y}+h)*${p}`;
      if (a === "slide_down") y = `${y}+(H-(${y}))*${p}`;
    };
    slide(l.enter, inS);
    if (end !== undefined) slide(l.exit, outS);
    const enable = `:enable='between(t,${n(start)},${n(end ?? 1e9)})'`;
    const out = `[${tag}o${k}]`;
    if (blend === "normal") {
      steps.push(`${base}[${lt}]overlay=x='${x}':y='${y}':eval=frame${enable}${out}`);
    } else {
      // Blend the layer's rectangle into the frame below it, in RGB.
      const x0 = Math.round(l.x ?? 0);
      const y0 = Math.round(l.y ?? 0);
      const inside = `between(X,${x0},${x0 + w - 1})*between(Y,${y0},${y0 + h - 1})*between(T,${n(start)},${n(end ?? 1e9)})`;
      steps.push(
        `${base}split[${tag}a${k}][${tag}b${k}]`,
        `[${tag}b${k}][${lt}]overlay=x=${x0}:y=${y0}${enable},format=gbrp[${tag}c${k}]`,
        `[${tag}a${k}]format=gbrp[${tag}d${k}]`,
        `[${tag}d${k}][${tag}c${k}]blend=all_expr='if(${inside},${BLEND_EXPR[blend]},A)',format=yuv420p${out}`,
      );
    }
    base = out;
    const anim = [l.enter && `in ${l.enter}`, l.exit && `out ${l.exit}`, l.keyframes && `${l.keyframes.length} keyframe(s)`, l.kenBurns && "ken burns", blend !== "normal" && blend]
      .filter(Boolean)
      .join(", ");
    did.push(`${m.still ? "image" : "video"} ${w}x${h}${anim ? ` (${anim})` : ""}`);
  });
  return { inputs, steps, out: base, summary: `overlay ${did.join("; ")}` };
}
