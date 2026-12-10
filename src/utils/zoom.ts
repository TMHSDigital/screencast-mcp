/**
 * Animated zoom-and-pan (#119): Screen Studio-style emphasis for screencasts.
 *
 * A zoom is a list of keyframes, each a rectangle of the source to fill the
 * frame by a given time. Between keyframes the view holds, then eases into
 * the next one over `transition` seconds (smoothstep). It is rendered with
 * zoompan (d=1: one output frame per input frame at a fixed size). A
 * scale + crop chain cannot do this: crop reads its input size once, so a
 * per-frame scale leaves it cropping the top-left corner. The source is
 * upscaled 2x first so zoompan's whole-pixel positions do not judder.
 *
 * Auto mode needs no input capture: it zooms toward where the screen changed,
 * using the same cell-grid differ as screen_diff, and zooms back out when
 * activity stops or the whole screen changes. All helpers are pure.
 */
import { ScreencastError } from "./errors.js";
import { diffFrames, type Rect } from "./diff.js";
import { type Quality } from "./targets.js";
import { encodeTail } from "./encode.js";
import { sumExpr } from "./expr.js";
import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
import { parseEventsJsonl } from "./events.js";

export const DEFAULT_TRANSITION_SEC = 0.6;
export const MAX_ZOOM = 6;
export const DEFAULT_AUTO_MAX_ZOOM = 2.5;

/** A user keyframe: a rectangle to fill the frame by time t, or the full frame. */
export interface ZoomKeyframe {
  t: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Zoom back out to the whole frame. */
  full?: boolean;
}

/** Internal view: zoom factor and centre, in source pixels. */
export interface View {
  t: number;
  z: number;
  cx: number;
  cy: number;
}

/** Turn keyframes into views for a W x H source, adding a full-frame start at
 * t=0 when the first keyframe is later. Pure. */
export function keyframesToViews(kfs: ZoomKeyframe[], W: number, H: number, maxZoom = MAX_ZOOM): View[] {
  if (kfs.length === 0) throw new ScreencastError("Give at least one keyframe.");
  const sorted = [...kfs].sort((a, b) => a.t - b.t);
  const views = sorted.map((k): View => {
    if (!Number.isFinite(k.t) || k.t < 0) throw new ScreencastError("Keyframe t must be a non-negative number.");
    if (k.full || k.width === undefined || k.height === undefined) return { t: k.t, z: 1, cx: W / 2, cy: H / 2 };
    if (!(k.width > 0) || !(k.height > 0)) throw new ScreencastError("Keyframe width and height must be positive.");
    const z = Math.max(1, Math.min(maxZoom, W / k.width, H / k.height));
    return { t: k.t, z, cx: (k.x ?? 0) + k.width / 2, cy: (k.y ?? 0) + k.height / 2 };
  });
  if (views[0] && views[0].t > 0) views.unshift({ t: 0, z: 1, cx: W / 2, cy: H / 2 });
  return views;
}

const n = (v: number) => Number(v.toFixed(4)).toString();

/** A zoompan expression for one view property over input time `it`: hold each
 * value, then ease (smoothstep) into the next over the transition before its
 * keyframe. Written as the first value plus one clipped ease term per change,
 * summed in groups, so any number of keyframes parses (#225). Pure. */
export function viewExpr(views: View[], key: "z" | "cx" | "cy", transition: number): string {
  const [first, ...rest] = views;
  if (!first) throw new ScreencastError("Give at least one keyframe.");
  const terms = [n(first[key])];
  let prev = first;
  for (const next of rest) {
    const a = prev[key];
    const b = next[key];
    const start = prev.t;
    prev = next;
    if (a === b) continue;
    const end = next.t;
    const T = Math.max(0.001, Math.min(transition, end - start));
    const s = `clip((it-${n(end - T)})/${n(T)},0,1)`;
    terms.push(`(${n(b - a)})*${s}*${s}*(3-2*${s})`);
  }
  return sumExpr(terms);
}

/** The zoom as one filter chain on a W x H stream. The source is upscaled
 * (2x up to 1920 wide, else 1x) so zoompan's whole-pixel steps do not judder.
 * This runs every frame through both rescales, so a render uses zoomGraph,
 * which applies it only where the view is zoomed. Pure. */
export function zoomFilter(views: View[], size: { width: number; height: number; fps: number }, transition = DEFAULT_TRANSITION_SEC): string {
  // zoompan writes one frame per input frame at `fps`, so the input is first
  // made constant-rate at that fps: variable-rate video, or a sped-up stream
  // in a pipeline, would otherwise come out the wrong length (#186).
  return `fps=${n(size.fps)},${zoomChain(views, size, transition)}`;
}

/** The upscale and zoompan, for a stream already at a constant `fps`. */
function zoomChain(views: View[], size: { width: number; height: number; fps: number }, transition: number): string {
  const { width: W, height: H, fps } = size;
  const up = W <= 1920 ? 2 : 1;
  const z = viewExpr(views, "z", transition);
  const cx = viewExpr(views, "cx", transition);
  const cy = viewExpr(views, "cy", transition);
  return (
    `scale=${W * up}:${H * up},` +
    `zoompan=z='${z}':x='clip((${cx})*${up}-iw/zoom/2,0,iw-iw/zoom)':y='clip((${cy})*${up}-ih/zoom/2,0,ih-ih/zoom)'` +
    `:d=1:s=${W}x${H}:fps=${n(fps)}`
  );
}

/** A run of frames, by index at the stream's frame rate; `to` is the first
 * frame after it, or null for "to the end". */
export interface FrameSpan {
  from: number;
  to: number | null;
}

/**
 * The spans where the view is not the whole frame (#475): from the start of
 * the ease into a zoomed view to the end of the ease back out. Outside them
 * every view is the full frame at zoom 1, so those frames need no rescale at
 * all. Follows viewExpr's timing: a view holds from its keyframe, and the ease
 * into the next one takes the last `transition` seconds before it (less when
 * the keyframes are closer). Edges are widened to whole frames. Pure.
 */
export function zoomedSpans(views: View[], transition: number, fps: number): FrameSpan[] {
  const spans: Array<[number, number]> = [];
  views.forEach((v, i) => {
    const prev = views[i - 1];
    const next = views[i + 1];
    // The ease into this view, when either end of it is zoomed.
    if (prev && (prev.z > 1 || v.z > 1)) spans.push([v.t - Math.max(0.001, Math.min(transition, v.t - prev.t)), v.t]);
    // This view held, until the ease into the next begins (or the video ends).
    if (v.z > 1) spans.push([v.t, next ? next.t - Math.max(0.001, Math.min(transition, next.t - v.t)) : Infinity]);
  });
  const frames = spans
    .map(([from, to]): FrameSpan => ({ from: Math.max(0, Math.floor(from * fps + 1e-6)), to: to === Infinity ? null : Math.ceil(to * fps - 1e-6) }))
    .filter((s) => s.to === null || s.to > s.from)
    .sort((x, y) => x.from - y.from);
  const merged: FrameSpan[] = [];
  for (const s of frames) {
    const last = merged[merged.length - 1];
    if (last && (last.to === null || s.from <= last.to)) {
      if (last.to !== null) last.to = s.to === null ? null : Math.max(last.to, s.to);
    } else merged.push({ ...s });
  }
  return merged;
}

/** A stretch with no zoom shorter than this is not worth cutting out. */
export const MIN_PASS_SEC = 2;
/** More zoomed spans than this and the whole stream takes the one chain: each
 * part repeats the zoom expression, so the graph would grow with their count. */
export const MAX_ZOOM_PARTS = 16;

/**
 * Where to cut the stream, from where it is zoomed (#475). Zoomed spans closer
 * than MIN_PASS_SEC are joined (and one that starts that near the beginning
 * starts at it), since the frames between them would save little; a span is
 * at least two frames, because ffmpeg's concat gives a one-frame part no
 * length and the next frame's timestamp then collides with it. Past
 * MAX_ZOOM_PARTS spans, or when the cuts would leave nothing out, the answer
 * is one span over everything. Pure.
 */
export function cutSpans(spans: FrameSpan[], fps: number): FrameSpan[] {
  const minPass = Math.max(2, Math.round(MIN_PASS_SEC * fps));
  const out: FrameSpan[] = [];
  for (const s of spans) {
    const span: FrameSpan = { from: s.from < minPass && out.length === 0 ? 0 : s.from, to: s.to === null ? null : Math.max(s.to, s.from + 2) };
    const last = out[out.length - 1];
    if (last && (last.to === null || span.from - last.to < minPass)) {
      if (last.to !== null) last.to = span.to === null ? null : Math.max(last.to, span.to);
    } else out.push(span);
  }
  return out.length > MAX_ZOOM_PARTS ? [{ from: 0, to: null }] : out;
}

/**
 * The zoom as filtergraph statements from `io.in` to `io.out` (#475). Only
 * the zoomed spans go through the upscale and zoompan; the frames between
 * them pass through untouched, and the parts are joined back in order. The
 * stream is cut by frame number after being made constant-rate, so every
 * frame lands in exactly one part and the frame count does not change.
 * cutSpans decides where the cuts are worth making.
 * `io.tag` keeps the labels in between unique in a larger graph. A view that
 * is zoomed from the first frame to the last is the one chain, as before.
 * Pure.
 */
export function zoomGraph(
  views: View[],
  size: { width: number; height: number; fps: number },
  transition: number,
  io: { in: string; out: string; tag: string },
): string[] {
  const spans = cutSpans(zoomedSpans(views, transition, size.fps), size.fps);
  const fpsFilter = `fps=${n(size.fps)}`;
  // Never zoomed: only the constant frame rate the zoom would have given.
  if (spans.length === 0) return [`${io.in}${fpsFilter}${io.out}`];
  const chain = zoomChain(views, size, transition);
  const [only] = spans;
  if (spans.length === 1 && only && only.from === 0 && only.to === null) return [`${io.in}${fpsFilter},${chain}${io.out}`];
  const parts: Array<FrameSpan & { zoom: boolean }> = [];
  let at: number | null = 0;
  for (const s of spans) {
    if (at !== null && s.from > at) parts.push({ from: at, to: s.from, zoom: false });
    parts.push({ ...s, zoom: true });
    at = s.to;
  }
  if (at !== null) parts.push({ from: at, to: null, zoom: false });
  const cut = (p: FrameSpan) => `trim=start_frame=${p.from}${p.to === null ? "" : `:end_frame=${p.to}`}`;
  // Each part restarts at 0 for concat. zoompan reads the original time (`it`)
  // of the frames it is given, so its expressions need no offset; a square
  // SAR on every part lets concat accept them together.
  const tail = "setpts=PTS-STARTPTS,setsar=1";
  const statements = [`${io.in}${fpsFilter},split=${parts.length}${parts.map((_, k) => `[${io.tag}zs${k}]`).join("")}`];
  parts.forEach((p, k) => {
    statements.push(`[${io.tag}zs${k}]${cut(p)},${p.zoom ? `${chain},` : ""}${tail}[${io.tag}zp${k}]`);
  });
  statements.push(`${parts.map((_, k) => `[${io.tag}zp${k}]`).join("")}concat=n=${parts.length}:v=1:a=0${io.out}`);
  return statements;
}

/** Render the zoom: zoomGraph over the video, with the click rings (if any)
 * drawn first. Pure. */
export function buildZoomArgs(
  input: string,
  output: string,
  views: View[],
  size: { width: number; height: number; fps: number },
  transition = DEFAULT_TRANSITION_SEC,
  quality: Quality = "standard",
  rings?: { clicks: ClickPoint[]; color: string },
): string[] {
  const { width: W, height: H, fps } = size;
  const ringed = !!rings && rings.clicks.length > 0;
  const zoom = zoomGraph(views, size, transition, { in: ringed ? "[out]" : "[0:v]", out: "[v]", tag: "" });
  // One chain with no rings is a plain -vf, as it always was.
  const single = zoom.length === 1 ? zoom[0]! : null;
  if (!ringed && single) {
    return ["-y", "-i", input, "-vf", single.slice("[0:v]".length, -"[v]".length), ...encodeTail({ quality, audio: "copy" }), output];
  }
  // Rings go on before the zoom, in source pixels, so they move with it.
  const graph = [...(ringed ? ["[0:v]null[in]", ...ringFilters(rings.clicks, W, H, fps, rings.color)] : []), ...zoom].join(";");
  return [
    "-y", "-i", input, "-filter_complex", graph,
    "-map", "[v]", "-map", "0:a?", ...encodeTail({ quality, audio: "copy" }), output,
  ];
}


export interface AutoOptions {
  /** Seconds between analysed frames (default 0.25). */
  step?: number;
  /** Stay zoomed this long after the last change (default 2). */
  holdSec?: number;
  maxZoom?: number;
  /** A change covering more than this share of the screen is a scene change:
   * zoom out instead of in (default 0.3). */
  globalFraction?: number;
  transition?: number;
}

/** Plan keyframes from a sequence of low-res gray frames (`w` x `h`, one per
 * `step` seconds) of a W x H source: zoom toward localised changes, hold,
 * and zoom out when activity stops or the whole screen changes. Pure. */
export function planAutoZoom(
  frames: Uint8Array[],
  w: number,
  h: number,
  W: number,
  H: number,
  opts: AutoOptions = {},
): ZoomKeyframe[] {
  const planner = createAutoZoomPlanner(w, h, W, H, opts);
  for (const f of frames) planner.push(f);
  return planner.finish();
}

/** planAutoZoom one frame at a time, keeping only the previous frame, so a
 * long video can be planned from a stream without buffering it (#241). */
export function createAutoZoomPlanner(
  w: number,
  h: number,
  W: number,
  H: number,
  opts: AutoOptions = {},
): { push(frame: Uint8Array): void; finish(): ZoomKeyframe[] } {
  const step = opts.step ?? 0.25;
  const hold = opts.holdSec ?? 2;
  const maxZoom = opts.maxZoom ?? DEFAULT_AUTO_MAX_ZOOM;
  const globalFraction = opts.globalFraction ?? 0.3;
  const T = opts.transition ?? DEFAULT_TRANSITION_SEC;
  const scale = W / w;
  const minW = W / maxZoom;
  const minH = H / maxZoom;

  type Focus = { start: number; last: number; box: Rect };
  const focuses: Focus[] = [];
  let cur: Focus | null = null;
  const close = () => {
    if (cur) focuses.push(cur);
    cur = null;
  };
  let prev: Uint8Array | null = null;
  let i = 0;
  const push = (frame: Uint8Array) => {
    const before = prev;
    prev = frame;
    if (!before) {
      i = 1;
      return;
    }
    const t = i++ * step;
    const d = diffFrames(before, frame, w, h, { scale });
    if (d.regions.length === 0) {
      if (cur && t - cur.last > hold) close();
      return;
    }
    if (d.changedFraction > globalFraction) {
      close();
      return;
    }
    const box = unionRects(d.regions);
    if (cur && t - cur.last <= hold && near(cur.box, box, W, H)) {
      cur.box = unionRects([cur.box, box]);
      cur.last = t;
    } else {
      close();
      cur = { start: t, last: t, box };
    }
  };

  const finish = (): ZoomKeyframe[] => {
    close();
    const kfs: ZoomKeyframe[] = [];
    let lastT = 0;
    for (const f of focuses) {
      const view = fitView(f.box, W, H, minW, minH);
      // Reach the zoom as the change starts; release `hold` after it ends.
      const inAt = Math.max(f.start, lastT + T);
      const outAt = Math.max(f.last + hold, inAt + T);
      kfs.push({ t: round(inAt), ...view }, { t: round(outAt), full: true });
      lastT = outAt;
    }
    return kfs;
  };
  return { push, finish };
}

const round = (v: number) => Math.round(v * 100) / 100;

function unionRects(rs: Rect[]): Rect {
  const x0 = Math.min(...rs.map((r) => r.x));
  const y0 = Math.min(...rs.map((r) => r.y));
  const x1 = Math.max(...rs.map((r) => r.x + r.width));
  const y1 = Math.max(...rs.map((r) => r.y + r.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Two boxes count as the same area of interest when the union is still
 * small enough to zoom into meaningfully (under half the screen each way). */
function near(a: Rect, b: Rect, W: number, H: number): boolean {
  const u = unionRects([a, b]);
  return u.width <= W / 2 && u.height <= H / 2;
}

/** Pad a box by 20%, grow it to the frame's aspect ratio and the minimum size
 * for maxZoom, and keep it inside the frame. Pure. */
export function fitView(box: Rect, W: number, H: number, minW: number, minH: number): Required<Pick<ZoomKeyframe, "x" | "y" | "width" | "height">> {
  let width = Math.max(box.width * 1.4, minW);
  let height = Math.max(box.height * 1.4, minH);
  const aspect = W / H;
  if (width / height > aspect) height = width / aspect;
  else width = height * aspect;
  width = Math.min(width, W);
  height = Math.min(height, H);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const x = Math.max(0, Math.min(W - width, cx - width / 2));
  const y = Math.max(0, Math.min(H - height, cy - height / 2));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Decode a video to low-res gray frames every `step` seconds, for planning. */
export function buildAnalysisArgs(input: string, size: { width: number; height: number }, step: number): string[] {
  return [
    "-v", "error", "-i", input, "-an",
    "-vf", `fps=${n(1 / step)},scale=${size.width}:${size.height}:flags=area,format=gray`,
    "-f", "rawvideo", "-",
  ];
}

/** A click to zoom toward or ring: video time and position in video pixels. */
export interface ClickPoint {
  t: number;
  x: number;
  y: number;
}

/**
 * Plan keyframes from clicks (#119, from the input event log #118). Clicks
 * less than `holdSec` apart form one zoomed-in run that pans from click to
 * click; the view is reached as each click happens (the ease starts
 * `transition` earlier, so the camera arrives with the cursor) and zooms out
 * `holdSec` after the run's last click. Pure.
 */
export function planClickZoom(clicks: ClickPoint[], W: number, H: number, opts: AutoOptions = {}): ZoomKeyframe[] {
  const hold = opts.holdSec ?? 2;
  const maxZoom = opts.maxZoom ?? DEFAULT_AUTO_MAX_ZOOM;
  const T = opts.transition ?? DEFAULT_TRANSITION_SEC;
  const minW = W / maxZoom;
  const minH = H / maxZoom;
  const pad = Math.min(W, H) * 0.05;
  const sorted = [...clicks].sort((a, b) => a.t - b.t);

  const kfs: ZoomKeyframe[] = [];
  let lastT = 0;
  let runEnd = -Infinity;
  for (const c of sorted) {
    const view = fitView({ x: c.x - pad, y: c.y - pad, width: 2 * pad, height: 2 * pad }, W, H, minW, minH);
    const prev = kfs[kfs.length - 1];
    // Already well inside the current view: no pan, just extend the run.
    if (prev && !prev.full && c.t - runEnd <= hold && insideView(prev, c)) {
      runEnd = c.t;
      continue;
    }
    if (c.t - runEnd > hold && kfs.length > 0) {
      // Close the previous run before starting a new one.
      const outAt = Math.max(runEnd + hold, lastT + T);
      kfs.push({ t: round(outAt), full: true });
      lastT = outAt;
    }
    const at = Math.max(c.t, lastT + T);
    kfs.push({ t: round(at), ...view });
    lastT = at;
    runEnd = c.t;
  }
  if (kfs.length > 0) kfs.push({ t: round(Math.max(runEnd + hold, lastT + T)), full: true });
  return kfs;
}

/** True when a point lies in the middle 70% of a view, away from its edges. */
function insideView(v: ZoomKeyframe, p: ClickPoint): boolean {
  const mx = v.width! * 0.15;
  const my = v.height! * 0.15;
  return p.x >= v.x! + mx && p.x <= v.x! + v.width! - mx && p.y >= v.y! + my && p.y <= v.y! + v.height! - my;
}

export const RING_SEC = 0.6;
export const DEFAULT_RING_COLOR = "#FF4545";
/** Most clicks one render will ring; more would make a very long filter graph. */
export const MAX_RINGS = 200;

/** Ring diameter in pixels for a W x H video: about 9% of the short side. */
export function ringSize(W: number, H: number): number {
  return Math.max(40, 2 * Math.round(Math.min(W, H) * 0.045));
}

/**
 * Filter chains that draw an expanding, fading ring at each click, applied to
 * `[in]` and ending at `[out]`. Each ring is its own short colour source whose
 * radius and alpha follow its own clock T, shifted to the click time. `io`
 * names the labels when the rings are one part of a larger graph (a pipeline
 * step): where they read from, where they end, and a prefix that keeps the
 * labels in between unique. Pure.
 */
export function ringFilters(
  clicks: ClickPoint[],
  W: number,
  H: number,
  fps: number,
  color: string,
  io: { in: string; out: string; tag: string } = { in: "[in]", out: "[out]", tag: "" },
): string[] {
  const D = ringSize(W, H);
  const c = D / 2;
  const th = Math.max(3, Math.round(D / 10));
  const r0 = c * 0.3;
  const dr = c - th / 2 - r0;
  const steps: string[] = [];
  let cur = io.in;
  clicks.forEach((k, i) => {
    // Solid for the first half, then fading; the ring grows the whole time.
    const alpha = `if(lt(abs(hypot(X-${c},Y-${c})-(${n(r0)}+${n(dr)}*T/${RING_SEC})),${th / 2}),255*min(1,2-2*T/${RING_SEC}),0)`;
    steps.push(
      `color=c=${color}:s=${D}x${D}:r=${n(fps)}:d=${RING_SEC},format=rgba,` +
        `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alpha}',setpts=PTS+${n(k.t)}/TB[${io.tag}ring${i}]`,
    );
    const out = i === clicks.length - 1 ? io.out : `[${io.tag}r${i}]`;
    steps.push(`${cur}[${io.tag}ring${i}]overlay=x=${n(k.x - c)}:y=${n(k.y - c)}:eof_action=pass${out}`);
    cur = out;
  });
  return steps;
}

/** In-frame clicks (mouse down) from an event log, or null if there is none. */
export function readClicks(path: string): ClickPoint[] | null {
  if (!existsSync(path)) return null;
  return parseEventsJsonl(readFileSync(path, "utf8"))
    .filter((e) => e.type === "down" && e.inFrame)
    .map((e) => ({ t: e.t, x: e.x, y: e.y }));
}

/** One zoom keyframe; shared with pipeline. */
export const zoomKeyframeSchema = z.object({
  t: z.number().nonnegative(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  full: z.boolean().optional(),
});
