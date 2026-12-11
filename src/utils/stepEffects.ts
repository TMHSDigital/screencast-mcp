/**
 * What each pipeline step does to the clock and the frame (#479), in one
 * table. Several places need to know whether a step's times or boxes still
 * refer to the source after the steps before it: retargeting an edit spec
 * (#403), redact with secrets or track (#384, #427, #442), and which steps a
 * still image can take in a timeline. They each kept their own list, and the
 * lists drifted. The table is a Record over the op union, so a new op does
 * not compile until it is classified here. Pure.
 */
import type { PipelineStepInput } from "./pipelineStep.js";

type Op = PipelineStepInput["op"];

/**
 * clock: "none" keeps every time where it was; "trim" and "cut" only remove
 * time, so a source time maps forward through mapTime; "other" moves or adds
 * time in a way a source time cannot follow (speed, freeze, reverse,
 * cut_idle, a title card's added seconds).
 *
 * frame: "none" keeps the picture's pixels where they were; "affine" crops or
 * scales, so a source box maps forward through a fixed scale and offset;
 * "moves" changes the geometry over time or past what a box can follow
 * (reframe's padding, zoom, backdrop, transform, stabilizing, an export's
 * resize).
 *
 * still: the step applies to a still image turned into a clip (timeline).
 */
interface StepEffect {
  clock: "none" | "trim" | "cut" | "other";
  frame: "none" | "affine" | "moves";
  still: boolean;
}

const E = (clock: StepEffect["clock"], frame: StepEffect["frame"], still = false): StepEffect => ({ clock, frame, still });

const EFFECTS: Record<Op, StepEffect> = {
  trim: E("trim", "none"),
  cut: E("cut", "none"),
  speed: E("other", "none"),
  cut_idle: E("other", "none"),
  freeze: E("other", "none"),
  // Lines are spoken over the clock as it is; fit "freeze" adds time: see stepEffect.
  narrate: E("none", "none"),
  reverse: E("other", "none"),
  // Intro or outro, a card adds seconds the source does not have.
  title_card: E("other", "none", true),
  // A new frame rate keeps every time where it was.
  fps: E("none", "none"),
  crop: E("none", "affine", true),
  scale: E("none", "affine", true),
  reframe: E("none", "moves", true),
  zoom: E("none", "moves", true),
  backdrop: E("none", "moves", true),
  transform: E("none", "moves", true),
  // Moves the content only with stabilize: see stepEffect.
  enhance: E("none", "none", true),
  export_preset: E("none", "moves"),
  export_gif: E("none", "moves"),
  redact: E("none", "none", true),
  callout: E("none", "none", true),
  text: E("none", "none", true),
  overlay: E("none", "none", true),
  color: E("none", "none", true),
  fade: E("none", "none", true),
  audio: E("none", "none"),
  music: E("none", "none"),
  burn_subtitles: E("none", "none"),
  keystroke_overlay: E("none", "none"),
  cursor: E("none", "none"),
};

/** The effect of one step, with the options that change it. */
export function stepEffect(step: PipelineStepInput): StepEffect {
  const e = EFFECTS[step.op];
  if (step.op === "enhance" && step.stabilize) return { ...e, frame: "moves" };
  if (step.op === "narrate" && step.fit === "freeze") return { ...e, clock: "other" };
  return e;
}

/** A step after which a source time cannot be followed onto the clock
 * (trims and cuts can: mapTime). */
export const retimes = (s: PipelineStepInput): boolean => stepEffect(s).clock === "other";

/** A step after which a source box cannot be followed onto the frame (crops
 * and scales can: a fixed scale and offset). */
export const movesContent = (s: PipelineStepInput): boolean => stepEffect(s).frame === "moves";

/** The ops a still image accepts in a timeline clip. */
export const STILL_OPS: ReadonlySet<Op> = new Set((Object.keys(EFFECTS) as Op[]).filter((op) => EFFECTS[op].still));
