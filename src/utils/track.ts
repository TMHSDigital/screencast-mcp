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
 * Follows one box (analysis pixels, in the first frame) through frames fed
 * one at a time (#474): it keeps only the template and the running position,
 * so a caller streaming frames from ffmpeg holds one frame at a time. Each
 * frame gets a coarse search every 2 px within `maxShift` of the last place,
 * refined around the best.
 */
export class RegionTracker {
  private readonly w: number;
  private readonly h: number;
  private readonly maxShift: number;
  private readonly minScore: number;
  private tpl: { t: Float32Array; norm: number } | null = null;
  private x: number;
  private y: number;
  private lostFor = 0;
  /** One point per frame fed (top-left, analysis px). */
  readonly points: PathPoint[] = [];

  constructor(
    private readonly fw: number,
    private readonly fh: number,
    box: Box,
    opts: { maxShift?: number; minScore?: number } = {},
  ) {
    this.w = Math.max(4, Math.min(box.w, fw));
    this.h = Math.max(4, Math.min(box.h, fh));
    this.maxShift = opts.maxShift ?? Math.round(fw / 8);
    this.minScore = opts.minScore ?? MIN_SCORE;
    this.x = Math.min(Math.max(0, Math.round(box.x)), fw - this.w);
    this.y = Math.min(Math.max(0, Math.round(box.y)), fh - this.h);
  }

  /** Match one frame; the first becomes the template. */
  push(t: number, f: Uint8Array): void {
    const { fw, fh, w, h } = this;
    if (!this.tpl) {
      this.tpl = template(f, fw, { x: this.x, y: this.y, w, h });
      this.points.push({ t, x: this.x, y: this.y });
      return;
    }
    const tpl = this.tpl;
    let best = { s: -2, x: this.x, y: this.y };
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
    search(this.x, this.y, 0, 1);
    if (best.s < 0.98) {
      search(this.x, this.y, this.maxShift, 2);
      search(best.x, best.y, 2, 1);
    }
    if (best.s >= this.minScore) {
      this.x = best.x;
      this.y = best.y;
      this.lostFor = 0;
      this.points.push({ t, x: this.x, y: this.y });
    } else {
      // Lost: hold here and grow a little more each frame it stays lost.
      this.lostFor++;
      this.points.push({ t, x: this.x, y: this.y, grow: Math.min(this.maxShift, 4 * this.lostFor) });
    }
  }
}

/** Track `box` through `frames` (see RegionTracker). Returns one point per
 * frame (top-left, analysis px). */
export function trackRegion(
  frames: ReadonlyArray<{ t: number; data: Uint8Array }>,
  fw: number,
  fh: number,
  box: Box,
  opts: { maxShift?: number; minScore?: number } = {},
): PathPoint[] {
  const tracker = new RegionTracker(fw, fh, box, opts);
  for (const f of frames) tracker.push(f.t, f.data);
  return tracker.points;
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

type TrackInput = { x: number; y: number; width: number; height: number; start?: number; end?: number; track?: "motion" };

/** A tracked region's window: [start, end) in seconds, at most MAX_TRACK_SEC. Pure. */
export function trackWindow(r: TrackInput, durationSec: number | null): { start: number; end: number } {
  const start = r.start ?? 0;
  const end = Math.min(r.end ?? durationSec ?? start + MAX_TRACK_SEC, start + MAX_TRACK_SEC);
  // At least one frame, as an empty window would leave the region untracked.
  return { start, end: Math.max(end, start + 1 / TRACK_FPS) };
}

/** Group the tracked regions (by index) whose windows overlap, so each group
 * is decoded once (#474). Pure. */
export function decodeGroups(windows: ReadonlyArray<{ index: number; start: number; end: number }>): Array<{ start: number; end: number; members: number[] }> {
  const sorted = [...windows].sort((a, b) => a.start - b.start || a.index - b.index);
  const groups: Array<{ start: number; end: number; members: number[] }> = [];
  for (const w of sorted) {
    const last = groups.at(-1);
    if (last && w.start <= last.end) {
      last.end = Math.max(last.end, w.end);
      last.members.push(w.index);
    } else groups.push({ start: w.start, end: w.end, members: [w.index] });
  }
  return groups;
}

/**
 * Track each region from its start to its end (or the video's end) on
 * TRACK_FPS frames TRACK_WIDTH wide, returning paths in source pixels and
 * seconds. Regions without `track` get no path. Frames are matched as ffmpeg
 * streams them, so one is alive at a time, and regions whose windows overlap
 * share one decode (#474).
 */
export async function trackRegions(
  input: string,
  regions: ReadonlyArray<TrackInput>,
  src: { width: number; height: number; durationSec: number | null },
  signal?: AbortSignal,
): Promise<Array<PathPoint[] | null>> {
  const aw = Math.min(TRACK_WIDTH, src.width) & ~1;
  const ah = Math.max(2, Math.round((src.height * aw) / src.width / 2) * 2);
  const s = aw / src.width;
  const out: Array<PathPoint[] | null> = regions.map(() => null);
  const windows = regions.flatMap((r, index) => (r.track === "motion" ? [{ index, ...trackWindow(r, src.durationSec) }] : []));
  // Half a frame of slack, so a region starting on the group's frame grid
  // gets the same frames it would from its own decode.
  const eps = 0.5 / TRACK_FPS;
  for (const g of decodeGroups(windows)) {
    const trackers = g.members.map((index) => {
      const r = regions[index]!;
      const w = windows.find((x) => x.index === index)!;
      return { index, w, tracker: new RegionTracker(aw, ah, { x: r.x * s, y: r.y * s, w: Math.round(r.width * s), h: Math.round(r.height * s) }) };
    });
    let k = 0;
    await runFfmpegFrames(
      ["-v", "error", "-ss", String(g.start), "-t", String(g.end - g.start), "-i", input, "-vf", `fps=${TRACK_FPS},scale=${aw}:${ah},format=gray`, "-f", "rawvideo", "-"],
      aw * ah,
      (f) => {
        const t = g.start + k++ / TRACK_FPS;
        for (const { w, tracker } of trackers) if (t >= w.start - eps && t < w.end - 1e-6) tracker.push(t, f);
      },
      jobTimeoutMs(g.end - g.start),
      { signal },
    );
    for (const { index, tracker } of trackers) {
      const r = regions[index]!;
      // Back to source pixels; the first point is the region as given.
      const scaled = simplifyPath(tracker.points).map((p) => ({ t: Math.round(p.t * 1000) / 1000, x: Math.round(p.x / s), y: Math.round(p.y / s), ...(p.grow && { grow: Math.round(p.grow / s) }) }));
      if (scaled[0]) scaled[0] = { ...scaled[0], x: r.x, y: r.y };
      out[index] = scaled;
    }
  }
  return out;
}
