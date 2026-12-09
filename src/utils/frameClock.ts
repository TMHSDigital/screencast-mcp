/**
 * Where a source pixel and a source second end up after some pipeline steps
 * (#479). The planner tracks this as it builds the filtergraph; redact with
 * secrets or track needs the same answer before planning (to find boxes in
 * the source and bring them onto a later step's frame and clock), and used to
 * re-derive it in three hand-written walks. This is the one walk they share,
 * and a test holds it to the planner's own geometry and time ops. Pure.
 */
import { ScreencastError } from "./errors.js";
import { mergeIntervals } from "./idle.js";
import { scaledSize, trimSpan } from "./media.js";
import type { TimeOp } from "./chapters.js";
import type { PipelineStepInput } from "./pipelineStep.js";
import { movesContent, retimes } from "./stepEffects.js";

/** Source pixels -> frame pixels: x * sx + ox, y * sy + oy. */
export interface FrameGeo {
  sx: number;
  sy: number;
  ox: number;
  oy: number;
}

export interface FrameClock {
  /** The frame size, while `geo` is set. */
  width: number;
  height: number;
  /** Null once a step moved the content past what a fixed box can follow. */
  geo: FrameGeo | null;
  /** The first step that did, by op. */
  movedBy?: PipelineStepInput["op"];
  /** The trims and cuts, as the planner records them. */
  timeOps: TimeOp[];
  /** Null when unknown, or once a step retimed the video. */
  durationSec: number | null;
  /** The first step that moved time in a way a source time cannot follow. */
  retimedBy?: PipelineStepInput["op"];
}

export function walkFrameAndClock(
  steps: readonly PipelineStepInput[],
  src: { width: number; height: number; durationSec: number | null },
): FrameClock {
  const st: FrameClock = { width: src.width, height: src.height, geo: { sx: 1, sy: 1, ox: 0, oy: 0 }, timeOps: [], durationSec: src.durationSec };
  steps.forEach((s, i) => {
    const at = i + 1;
    if (s.op === "crop") {
      if (st.geo) st.geo = { ...st.geo, ox: st.geo.ox - s.x, oy: st.geo.oy - s.y };
      st.width = s.width;
      st.height = s.height;
    } else if (s.op === "scale" && (s.width !== undefined || s.height !== undefined)) {
      const next = scaledSize(st.width, st.height, s);
      const g = st.geo;
      if (g) st.geo = { sx: (g.sx * next.width) / st.width, sy: (g.sy * next.height) / st.height, ox: (g.ox * next.width) / st.width, oy: (g.oy * next.height) / st.height };
      st.width = next.width;
      st.height = next.height;
    } else if (movesContent(s)) {
      st.geo = null;
      st.movedBy ??= s.op;
    }
    if (s.op === "trim") {
      let span: { start: number; end: number };
      try {
        // An open-ended trim runs to the end. The planner refuses it, with
        // the step's number, when it plans; this walk runs before that.
        span =
          s.end === undefined && s.duration === undefined
            ? { start: s.start, end: st.durationSec ?? Number.POSITIVE_INFINITY }
            : trimSpan(s, st.durationSec);
      } catch (err) {
        if (err instanceof ScreencastError) throw new ScreencastError(`step ${at}: ${err.message}`);
        throw err;
      }
      st.timeOps.push({ op: "trim", start: span.start, end: span.end });
      st.durationSec = Number.isFinite(span.end) ? span.end - span.start : null;
    } else if (s.op === "cut") {
      const spans = mergeIntervals(s.ranges, st.durationSec);
      st.timeOps.push({ op: "cut", spans });
      if (st.durationSec !== null) st.durationSec -= spans.reduce((sum, c) => sum + (c.end - c.start), 0);
    } else if (retimes(s)) {
      st.durationSec = null;
      st.retimedBy ??= s.op;
    }
  });
  return st;
}
