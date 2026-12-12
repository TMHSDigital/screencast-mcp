/**
 * A layer that gets out of the way of clicks (#435): with an event log, a
 * webcam bubble (or any overlay layer) moves to a free corner before a logged
 * click lands under it, and back once its home has been quiet for a while.
 * Pure planning: the result is x/y keyframes on the video's clock.
 */
export interface Point {
  t: number;
  x: number;
  y: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AvoidKeyframe {
  t: number;
  x: number;
  y: number;
  ease?: "inOut";
}

/** How the layer moves: it is clear `leadSec` before a click, a move takes
 * `moveSec`, and it goes home only after `holdSec` with no click there. */
export const AVOID_TIMING = { leadSec: 0.2, moveSec: 0.3, holdSec: 2 } as const;
/** Pixels around the layer that still count as under it. */
export const AVOID_MARGIN = 12;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

function inside(b: Box, p: Point, margin: number): boolean {
  return p.x >= b.x - margin && p.x <= b.x + b.w + margin && p.y >= b.y - margin && p.y <= b.y + b.h + margin;
}

/** The places a layer can move to: mirrored across, then up/down, then both. */
function candidates(home: Box, frame: { width: number; height: number }): Box[] {
  const mx = frame.width - home.w - home.x;
  const my = frame.height - home.h - home.y;
  return [
    { ...home, x: mx },
    { ...home, y: my },
    { ...home, x: mx, y: my },
  ].filter((b) => b.x !== home.x || b.y !== home.y);
}

/**
 * Keyframes that keep `home` (the layer's box, in output pixels) off every
 * click in `clicks` between `start` and `end`. Returns null when no click is
 * ever under the layer, so the layer stays static. The layer moves before a
 * click under it, stays away while clicks keep landing on its home, and moves
 * back only after `holdSec` of quiet there, so it never bounces. A move away
 * goes to the first other corner with no click in the same stretch; if every
 * corner has one, it takes the corner with the fewest.
 */
export function avoidKeyframes(
  home: Box,
  frame: { width: number; height: number },
  clicks: readonly Point[],
  start: number,
  end: number,
  margin = AVOID_MARGIN,
): AvoidKeyframe[] | null {
  const { leadSec, moveSec, holdSec } = AVOID_TIMING;
  const cs = clicks.filter((c) => c.t >= start && c.t <= end).sort((a, b) => a.t - b.t);
  const alts = candidates(home, frame);
  if (alts.length === 0 || !cs.some((c) => inside(home, c, margin))) return null;
  const at = (b: Box) => ({ x: b.x, y: b.y });
  const keys: AvoidKeyframe[] = [{ t: r3(start), ...at(home) }];
  let pos: Box = home;
  // Clicks under home, in order; each starts or extends a stretch away.
  const homeHits = cs.filter((c) => inside(home, c, margin));
  let k = 0;
  while (k < homeHits.length) {
    // One stretch away: from this hit until a gap of holdSec (plus the two
    // moves) with no hit at home.
    const first = homeHits[k]!;
    let last = first;
    while (k + 1 < homeHits.length && homeHits[k + 1]!.t - last.t < holdSec + 2 * moveSec + leadSec) last = homeHits[++k]!;
    k++;
    const leaveEnd = Math.max(start, first.t - leadSec);
    const leaveStart = Math.max(start, leaveEnd - moveSec, keys.at(-1)!.t);
    const back = last.t + holdSec;
    // Where to go: the corner with the fewest clicks while away.
    const during = cs.filter((c) => c.t >= leaveStart && c.t <= Math.min(end, back + moveSec));
    const away = alts
      .map((b, i) => ({ b, i, n: during.filter((c) => inside(b, c, margin)).length }))
      .sort((a, b) => a.n - b.n || a.i - b.i)[0]!.b;
    if (leaveStart > keys.at(-1)!.t) keys.push({ t: r3(leaveStart), ...at(pos) });
    keys.push({ t: r3(Math.max(leaveEnd, leaveStart)), ...at(away), ease: "inOut" });
    pos = away;
    if (back + moveSec <= end) {
      keys.push({ t: r3(back), ...at(away) });
      keys.push({ t: r3(back + moveSec), ...at(home), ease: "inOut" });
      pos = home;
    }
  }
  return keys;
}
