/**
 * Motion tracking for redaction (#427): follow a region (scrolling text, a
 * dragged window) through the video by template matching on small gray
 * frames, so a blur or box moves with it. When the match is lost the box
 * stays where it last was and grows (fail closed: never uncovered).
 *
 * trackRegion, simplifyPath and pathExpr are pure; trackRegions streams the
 * frames from ffmpeg.
 */
import { ScreencastError } from "./errors.js";
import { runFfmpegFrames } from "./ffmpeg.js";
import { jobTimeoutMs } from "./jobs.js";
import { sumExpr } from "./expr.js";

/** Analysis frames are this wide (or the source's width, if smaller). */
export const TRACK_WIDTH = 480;
export const TRACK_FPS = 10;
/** A match below this normalized correlation counts as lost. */
export const MIN_SCORE = 0.55;
/** Longest stretch one region is tracked over. */
export const MAX_TRACK_SEC = 600;

export interface PathPoint {
  t: number;
  x: number;
  y: number;
  /** The match was lost here: the box holds and grows by `grow` px. */
  grow?: number;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Template statistics: mean-removed pixels and their norm. */
function template(frame: Uint8Array, fw: number, b: Box): { t: Float32Array; norm: number } {
  const t = new Float32Array(b.w * b.h);
  let sum = 0;
  for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) sum += frame[(b.y + y) * fw + b.x + x]!;
  const mean = sum / t.length;
  let sq = 0;
  for (let y = 0; y < b.h; y++) {
    for (let x = 0; x < b.w; x++) {
      const v = frame[(b.y + y) * fw + b.x + x]! - mean;
      t[y * b.w + x] = v;
      sq += v * v;
    }
  }
  return { t, norm: Math.sqrt(sq) };
}

/** Normalized cross-correlation of the template at (x, y) in the frame. */
function ncc(frame: Uint8Array, fw: number, tpl: { t: Float32Array; norm: number }, w: number, h: number, x: number, y: number): number {
  let sum = 0;
  let sq = 0;
  let dot = 0;
  for (let j = 0; j < h; j++) {
    const row = (y + j) * fw + x;
    for (let i = 0; i < w; i++) {
      const v = frame[row + i]!;
      sum += v;
      sq += v * v;
      dot += v * tpl.t[j * w + i]!;
    }
  }
  const n = w * h;
  const varSum = sq - (sum * sum) / n;
  if (varSum <= 1e-6 || tpl.norm <= 1e-6) return 0;
  // The template is mean-removed, so dot equals the covariance sum.
  return dot / (Math.sqrt(varSum) * tpl.norm);
}

/**
 * Track `box` (analysis pixels, in the first frame) through `frames`:
 * a coarse search every 2 px within `maxShift` of the last place, refined
 * around the best. Returns one point per frame (top-left, analysis px).
 */
export function trackRegion(
  frames: ReadonlyArray<{ t: number; data: Uint8Array }>,
  fw: number,
  fh: number,
  box: Box,
  opts: { maxShift?: number; minScore?: number } = {},
): PathPoint[] {
  if (frames.length === 0) return [];
  const w = Math.max(4, Math.min(box.w, fw));
  const h = Math.max(4, Math.min(box.h, fh));
  const maxShift = opts.maxShift ?? Math.round(fw / 8);
  const minScore = opts.minScore ?? MIN_SCORE;
  const first = frames[0]!;
  let x = Math.min(Math.max(0, Math.round(box.x)), fw - w);
  let y = Math.min(Math.max(0, Math.round(box.y)), fh - h);
  const tpl = template(first.data, fw, { x, y, w, h });
  const out: PathPoint[] = [{ t: first.t, x, y }];
  let lostFor = 0;
  for (let k = 1; k < frames.length; k++) {
    const f = frames[k]!.data;
    let best = { s: -2, x, y };
    const search = (cx: number, cy: number, r: number, step: number) => {
      for (let dy = -r; dy <= r; dy += step) {
        const yy = cy + dy;
        if (yy < 0 || yy > fh - h) continue;
        for (let dx = -r; dx <= r; dx += step) {
          const xx = cx + dx;
          if (xx < 0 || xx > fw - w) continue;
          const s = ncc(f, fw, tpl, w, h, xx, yy);
          if (s > best.s) best = { s, x: xx, y: yy };
        }
      }
    };
    // The template's own place first: a still region costs one match.
    search(x, y, 0, 1);
    if (best.s < 0.98) {
      search(x, y, maxShift, 2);
      search(best.x, best.y, 2, 1);
    }
    if (best.s >= minScore) {
      x = best.x;
      y = best.y;
      lostFor = 0;
      out.push({ t: frames[k]!.t, x, y });
    } else {
      // Lost: hold here and grow a little more each frame it stays lost.
      lostFor++;
      out.push({ t: frames[k]!.t, x, y, grow: Math.min(maxShift, 4 * lostFor) });
    }
  }
  return out;
}

/** Drop points a straight line between their neighbours already places
 * within `tol` px (lost points are always kept). */
export function simplifyPath(points: readonly PathPoint[], tol = 1): PathPoint[] {
  if (points.length <= 2) return [...points];
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const rdp = (a: number, b: number) => {
    const pa = points[a]!;
    const pb = points[b]!;
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const p = points[i]!;
      if (p.grow) keep[i] = true;
      const f = (p.t - pa.t) / Math.max(1e-9, pb.t - pa.t);
      const d = Math.max(Math.abs(pa.x + (pb.x - pa.x) * f - p.x), Math.abs(pa.y + (pb.y - pa.y) * f - p.y));
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol && at > 0) {
      keep[at] = true;
      rdp(a, at);
      rdp(at, b);
    }
  };
  rdp(0, points.length - 1);
  return points.filter((_, i) => keep[i]);
}

const n = (v: number) => Number(v.toFixed(3)).toString();

/** A piecewise-linear expression in t for one coordinate of a path (plus
 * `offset`), clamped to [lo, hi]; held before the first point and after the
 * last. A lost stretch holds its position; the caller grows the box. */
export function pathExpr(points: readonly PathPoint[], axis: "x" | "y", lo: number, hi: number, offset = 0): string {
  if (points.length === 0) throw new ScreencastError("Internal: an empty path.");
  const v = (p: PathPoint) => p[axis] + offset;
  const terms = [n(v(points[0]!))];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const d = v(b) - v(a);
    if (Math.abs(d) < 0.01) continue;
    const span = Math.max(0.001, b.t - a.t);
    terms.push(`${n(d)}*clip((t-${n(a.t)})/${n(span)},0,1)`);
  }
  return `clip(${sumExpr(terms)},${n(lo)},${n(hi)})`;
}

/** The most a path's box grows anywhere (lost stretches), for its size. */
export const maxGrow = (points: readonly PathPoint[]) => points.reduce((m, p) => Math.max(m, p.grow ?? 0), 0);

/**
 * Track each region from its start to its end (or the video's end) on
 * TRACK_FPS frames TRACK_WIDTH wide, returning paths in source pixels and
 * seconds. Regions without `track` get no path.
 */
export async function trackRegions(
  input: string,
  regions: ReadonlyArray<{ x: number; y: number; width: number; height: number; start?: number; end?: number; track?: "motion" }>,
  src: { width: number; height: number; durationSec: number | null },
  signal?: AbortSignal,
): Promise<Array<PathPoint[] | null>> {
  const aw = Math.min(TRACK_WIDTH, src.width) & ~1;
  const ah = Math.max(2, Math.round((src.height * aw) / src.width / 2) * 2);
  const s = aw / src.width;
  const out: Array<PathPoint[] | null> = [];
  for (const r of regions) {
    if (r.track !== "motion") {
      out.push(null);
      continue;
    }
    const start = r.start ?? 0;
    const end = Math.min(r.end ?? src.durationSec ?? start + MAX_TRACK_SEC, start + MAX_TRACK_SEC);
    const frames: Array<{ t: number; data: Uint8Array }> = [];
    let k = 0;
    await runFfmpegFrames(
      ["-v", "error", "-ss", String(start), "-t", String(Math.max(0.1, end - start)), "-i", input, "-vf", `fps=${TRACK_FPS},scale=${aw}:${ah},format=gray`, "-f", "rawvideo", "-"],
      aw * ah,
      (f) => frames.push({ t: start + k++ / TRACK_FPS, data: f }),
      jobTimeoutMs(end - start),
      { signal },
    );
    const path = trackRegion(frames, aw, ah, { x: r.x * s, y: r.y * s, w: Math.round(r.width * s), h: Math.round(r.height * s) });
    // Back to source pixels; the first point is the region as given.
    const scaled = simplifyPath(path).map((p) => ({ t: Math.round(p.t * 1000) / 1000, x: Math.round(p.x / s), y: Math.round(p.y / s), ...(p.grow && { grow: Math.round(p.grow / s) }) }));
    if (scaled[0]) scaled[0] = { ...scaled[0], x: r.x, y: r.y };
    out.push(scaled);
  }
  return out;
}
