/**
 * Fades, freeze frames, and reverse (#420): pipeline ops that build filter
 * fragments for the current video label and the linear audio chain.
 *
 * A fragment may hold its own labelled sub-graph (split ... concat); its
 * labels are namespaced by the step's tag, and it starts and ends on one
 * stream, so it chains with commas like any single filter (and works in a
 * probe's -af too). All of this is pure.
 */
import { ScreencastError } from "./errors.js";
import { r3 } from "./num.js";
import { validateColor } from "./validate.js";

/** Reverse buffers every frame of the range in memory. */
const MAX_REVERSE_SEC = 30;
export const MAX_FREEZE_SEC = 60;

interface FadeStep {
  in?: number;
  out?: number;
  at?: number;
  duration?: number;
  color?: string;
  audio?: boolean;
}

export interface Frame {
  width: number;
  height: number;
  fps: number;
}

/** A color for a filter option that wants hex as 0x: checked by the one
 * color check (validateColor), then #rrggbb becomes 0xrrggbb. */
export function filterColor(c: string | undefined, fallback = "black", label = "color", opts: { alpha?: boolean } = {}): string {
  const v = validateColor(c ?? fallback, label, opts);
  return v.startsWith("#") ? `0x${v.slice(1)}` : v;
}

/**
 * Fade in at the start and/or out at the end (`in`, `out` seconds), or dip to
 * a color and back around `at` (`duration` long in all). Video only, or the
 * audio too (default). Returns the video filters (a dip draws a fading color
 * layer over the frame) and the audio filters.
 */
export function fadeParts(s: FadeStep, frame: Frame, dur: number | null, tag: string): { video: string; audio: string[]; summary: string } {
  const color = filterColor(s.color);
  const audio = s.audio ?? true;
  const edge = s.in !== undefined || s.out !== undefined;
  if (edge === (s.at !== undefined)) throw new ScreencastError("fade takes in and/or out (the ends), or at (a dip mid-video).");
  if (edge) {
    const v: string[] = [];
    const a: string[] = [];
    const did: string[] = [];
    if (s.in) {
      v.push(`fade=t=in:st=0:d=${s.in}:color=${color}`);
      if (audio) a.push(`afade=t=in:st=0:d=${s.in}`);
      did.push(`in ${s.in}s`);
    }
    if (s.out) {
      if (dur === null) throw new ScreencastError("fade out needs the video's length, which could not be read.");
      if (s.out > dur) throw new ScreencastError(`fade out ${s.out}s is longer than the ${r3(dur)}s video.`);
      const st = r3(dur - s.out);
      v.push(`fade=t=out:st=${st}:d=${s.out}:color=${color}`);
      if (audio) a.push(`afade=t=out:st=${st}:d=${s.out}`);
      did.push(`out ${s.out}s`);
    }
    if (v.length === 0) throw new ScreencastError("fade in/out must be longer than 0 s.");
    return { video: v.join(","), audio: a, summary: `fade ${did.join(", ")} (${s.color ?? "black"})` };
  }
  const at = s.at!;
  const d = s.duration ?? 1;
  const h = r3(d / 2);
  if (dur !== null && at > dur) throw new ScreencastError(`fade at ${at}s is past the end of the ${r3(dur)}s video.`);
  const from = r3(Math.max(0, at - h));
  // The rise is shorter when the dip is nearer the start than h, so picture
  // and sound both bottom out at `at` (#625).
  const rise = r3(at - from);
  // A color layer whose alpha rises then falls, laid over from `from`; the
  // frame passes untouched before and after it.
  const layer =
    `color=c=${color}:s=${frame.width}x${frame.height}:r=${r3(frame.fps)}:d=${r3(rise + h)},format=yuva420p,` +
    `${rise > 0 ? `fade=t=in:st=0:d=${rise}:alpha=1,` : ""}fade=t=out:st=${rise}:d=${h}:alpha=1,setpts=PTS+${from}/TB[${tag}k]`;
  const video = `null[${tag}m];${layer};[${tag}m][${tag}k]overlay=eof_action=pass:format=auto`;
  const fall = `if(between(t,${at},${r3(at + h)}),(t-${at})/${h},1)`;
  const curve = rise === h ? `if(between(t,${r3(at - h)},${r3(at + h)}),abs(t-${at})/${h},1)` : rise > 0 ? `if(between(t,${from},${at}),(${at}-t)/${rise},${fall})` : fall;
  const a = audio ? [`volume=volume='${curve}':eval=frame`] : [];
  return { video, audio: a, summary: `fade dip to ${s.color ?? "black"} at ${at}s (${d}s)` };
}

/**
 * Hold the frame at `at` for `duration` seconds (Camtasia's "extend frame"),
 * with silence under it. Later times move by `duration`.
 */
export function freezeParts(at: number, duration: number, dur: number | null, tag: string, fps?: number): { video: string; audio: string } {
  if (duration <= 0 || duration > MAX_FREEZE_SEC) throw new ScreencastError(`freeze duration must be in (0, ${MAX_FREEZE_SEC}] seconds.`);
  if (dur !== null && at > dur) throw new ScreencastError(`freeze at ${at}s is past the end of the ${r3(dur)}s video.`);
  const ms = Math.round(duration * 1000);
  if (at <= 0) return { video: `tpad=start_mode=clone:start_duration=${duration}`, audio: `adelay=delays=${ms}:all=1` };
  // Inside the last frame's interval there is no later frame for a split to
  // keep, so that is a freeze at the end too (#549).
  const lastFrame = fps && fps > 0 ? 1 / fps : 0.001;
  if (dur !== null && at >= dur - lastFrame) {
    // Padded without limit and cut at the new length: tpad's start padding
    // (an earlier freeze) leaves the stream's end time where it was, and a
    // stop_duration measured from it then adds nothing to the picture (#539).
    return { video: `tpad=stop_mode=clone:stop=-1,trim=end=${r3(dur + duration)}`, audio: `apad=pad_dur=${duration}` };
  }
  const video =
    `split[${tag}a][${tag}b];[${tag}a]trim=end=${at},setpts=PTS-STARTPTS[${tag}a1];` +
    `[${tag}b]trim=start=${at},setpts=PTS-STARTPTS,tpad=start_mode=clone:start_duration=${duration}[${tag}b1];` +
    `[${tag}a1][${tag}b1]concat=n=2:v=1:a=0`;
  const audio =
    `asplit[${tag}x][${tag}y];[${tag}x]atrim=end=${at},asetpts=PTS-STARTPTS[${tag}x1];` +
    `[${tag}y]atrim=start=${at},asetpts=PTS-STARTPTS,adelay=delays=${ms}:all=1[${tag}y1];` +
    `[${tag}x1][${tag}y1]concat=n=2:v=0:a=1`;
  return { video, audio };
}

/**
 * Play [start, end) backwards in place (`replace`), or play it forwards then
 * backwards (`boomerang`, which makes the video that much longer).
 */
export function reverseParts(
  start: number,
  end: number,
  mode: "replace" | "boomerang",
  dur: number | null,
  tag: string,
): { video: string; audio: string; addedSec: number } {
  if (dur === null) throw new ScreencastError("reverse needs the video's length, which could not be read.");
  const e = Math.min(end, dur);
  if (!(e > start)) throw new ScreencastError(`reverse range ${start}-${end}s is empty for the ${r3(dur)}s video.`);
  if (e - start > MAX_REVERSE_SEC) throw new ScreencastError(`reverse at most ${MAX_REVERSE_SEC}s at a time (it holds every frame in memory).`);
  const build = (a: boolean) => {
    const [split, trim, pts, rev, cat] = a
      ? // areverse restamps by 1/sample-rate; an earlier audio concat leaves
        // 1/1000000, which squeezed the reversed span into 0.1 s (#618).
        ["asplit", "atrim", "asetpts", "asettb=1/sr,areverse", "v=0:a=1"]
      : ["split", "trim", "setpts", "reverse", "v=1:a=0"];
    const k = a ? `${tag}r` : `${tag}q`;
    const parts: string[] = [];
    const steps: string[] = [];
    if (start > 0) parts.push(`[${k}0]${trim}=end=${start},${pts}=PTS-STARTPTS[${k}0o]`);
    const mid = `${trim}=start=${start}:end=${r3(e)},${pts}=PTS-STARTPTS`;
    if (mode === "boomerang") parts.push(`[${k}1]${mid}[${k}1o]`, `[${k}2]${mid},${rev}[${k}2o]`);
    else parts.push(`[${k}1]${mid},${rev}[${k}1o]`);
    if (e < dur - 0.001) parts.push(`[${k}3]${trim}=start=${r3(e)},${pts}=PTS-STARTPTS[${k}3o]`);
    const ins = parts.map((p) => p.slice(0, p.indexOf("]") + 1));
    const outs = parts.map((p) => p.slice(p.lastIndexOf("[")));
    steps.push(`${split}=${parts.length}${ins.join("")}`, ...parts, `${outs.join("")}concat=n=${parts.length}:${cat}`);
    return steps.join(";");
  };
  return { video: build(false), audio: build(true), addedSec: mode === "boomerang" ? r3(e - start) : 0 };
}

/** Ways to change the frame rate (#421): drop or repeat frames, blend
 * neighbours, or synthesize in-betweens by motion estimation (slow). */
export const FPS_METHODS = ["drop", "blend", "motion"] as const;
type FpsMethod = (typeof FPS_METHODS)[number];

/** Motion interpolation is slow; past this much output, blend instead. */
const MAX_MOTION_SEC = 120;

/** A filter that makes the stream `fps` frames per second by `method`.
 * `outSec` (the stream's length) caps motion interpolation. */
export function fpsFilter(fps: number, method: FpsMethod, outSec: number | null): string {
  if (!(fps > 0) || fps > 240) throw new ScreencastError("fps must be in (0, 240].");
  const f = Number(fps.toFixed(3));
  if (method === "drop") return `fps=${f}`;
  if (method === "blend") return `framerate=fps=${f}`;
  if (outSec !== null && outSec > MAX_MOTION_SEC) {
    throw new ScreencastError(`motion interpolation is limited to ${MAX_MOTION_SEC}s of output (this is ${Math.round(outSec)}s); use "blend", or trim first.`);
  }
  return `minterpolate=fps=${f}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`;
}
