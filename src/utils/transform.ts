/**
 * Transform and enhance (#419): rotate by quarter turns, mirror, straighten
 * by a small angle (zoomed in just enough to hide the corners), and clean-up
 * filters: sharpen, video denoise, stabilize, deinterlace. Pure builders.
 *
 * Stabilizing (#432) is two-pass vidstab when the ffmpeg build has it: a
 * detect pass writes the camera motion to a .trf file, which the transform
 * in the main command reads. Without it, single-pass deshake.
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { escapeFilterPath } from "./fonts.js";

export const VIDEO_DENOISE = ["light", "medium", "strong"] as const;
export const STABILIZE_METHODS = ["deshake", "vidstab"] as const;
export type StabilizeMethod = (typeof STABILIZE_METHODS)[number];

export const transformOptionsSchema = {
  rotate: z.union([z.literal(90), z.literal(180), z.literal(270)]).optional().describe("Clockwise."),
  flipH: z.boolean().optional(),
  flipV: z.boolean().optional(),
  straighten: z.number().min(-45).max(45).optional().describe("Degrees clockwise, cropped to fill."),
};

export const enhanceOptionsSchema = {
  sharpen: z.number().min(0).max(1).optional(),
  denoise: z.enum(VIDEO_DENOISE).optional(),
  stabilize: z.boolean().optional(),
  method: z.enum(STABILIZE_METHODS).optional().describe("Stabilizer; default vidstab if ffmpeg has it."),
  deinterlace: z.boolean().optional(),
};

export interface TransformOptions {
  rotate?: 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  straighten?: number;
}

export interface EnhanceOptions {
  sharpen?: number;
  denoise?: (typeof VIDEO_DENOISE)[number];
  stabilize?: boolean;
  /** Which stabilizer; unset means deshake here (the pipeline run picks vidstab when the build has it). */
  method?: StabilizeMethod;
  deinterlace?: boolean;
}

const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const even = (v: number) => Math.max(2, Math.ceil(v / 2) * 2);

/**
 * How much a W x H frame turned by `deg` must grow so the turned picture
 * still covers the whole frame (no corners show).
 */
export function straightenScale(w: number, h: number, deg: number): number {
  const a = (Math.abs(deg) * Math.PI) / 180;
  return Math.cos(a) + Math.max(w / h, h / w) * Math.sin(a);
}

/** The transform step's filters and the frame size after them. */
export function transformParts(o: TransformOptions, w: number, h: number): { video: string; width: number; height: number; summary: string } {
  const f: string[] = [];
  const did: string[] = [];
  let W = w;
  let H = h;
  if (o.rotate === 90 || o.rotate === 270) {
    f.push(o.rotate === 90 ? "transpose=clock" : "transpose=cclock");
    [W, H] = [H, W];
    did.push(`rotate ${o.rotate}`);
  } else if (o.rotate === 180) {
    f.push("hflip,vflip");
    did.push("rotate 180");
  }
  if (o.flipH) {
    f.push("hflip");
    did.push("flip horizontal");
  }
  if (o.flipV) {
    f.push("vflip");
    did.push("flip vertical");
  }
  if (o.straighten) {
    const s = straightenScale(W, H, o.straighten);
    // Grow, turn, and keep the centre W x H.
    f.push(`scale=${even(W * s)}:${even(H * s)}`, `rotate=a=${r4((o.straighten * Math.PI) / 180)}:ow=${W}:oh=${H}:c=black`);
    did.push(`straighten ${o.straighten} deg`);
  }
  if (f.length === 0) throw new ScreencastError("transform changes nothing: give rotate, flipH, flipV or straighten.");
  return { video: f.join(","), width: W, height: H, summary: `transform ${did.join(", ")}` };
}

const HQDN3D: Record<(typeof VIDEO_DENOISE)[number], string> = {
  light: "2:1.5:3:2.5",
  medium: "4:3:6:4.5",
  strong: "7:5:10:8",
};

/** A .trf path as a filter option value: forward slashes, and the drive
 * colon, quotes and graph delimiters escaped for both parsing levels. */
export const trfOption = (path: string): string => escapeFilterPath(path);

/** vidstab's two filters (#432). The detect pass writes `trf` (already
 * escaped, see trfOption); the transform smooths over about a second and
 * zooms just enough to hide the borders the correction leaves (optzoom). */
export function vidstabFilters(trf: string, fps: number): { detect: string; transform: string } {
  const smoothing = Math.min(30, Math.max(5, Math.round(fps / 2)));
  return {
    detect: `vidstabdetect=result=${trf}:shakiness=5:accuracy=15`,
    transform: `vidstabtransform=input=${trf}:smoothing=${smoothing}:zoom=0:optzoom=1`,
  };
}

/** The enhance step's filters, in a sensible order: deinterlace, stabilize,
 * denoise, sharpen. With `method: "vidstab"`, `detect` is the filter chain of
 * the pass that must run first, on the same input as `video`; `trf` is the
 * motion file's escaped path and `fps` the frame rate at this step. */
export function enhanceParts(
  o: EnhanceOptions,
  vidstab: { trf: string; fps: number } = { trf: "<stabilize.trf>", fps: 30 },
): { video: string; summary: string; detect?: string; stabilize?: StabilizeMethod } {
  const f: string[] = [];
  const did: string[] = [];
  let detect: string | undefined;
  let stabilize: StabilizeMethod | undefined;
  if (o.method && !o.stabilize) throw new ScreencastError("enhance method picks the stabilizer: give stabilize: true with it.");
  if (o.deinterlace) {
    f.push("bwdif=mode=send_frame");
    did.push("deinterlace");
  }
  if (o.stabilize) {
    stabilize = o.method ?? "deshake";
    if (stabilize === "vidstab") {
      const v = vidstabFilters(vidstab.trf, vidstab.fps);
      // The detect pass sees what the transform will: the frames after any deinterlace.
      detect = [...f, v.detect].join(",");
      f.push(v.transform);
      did.push("stabilize (vidstab, two-pass)");
    } else {
      // One pass, so it fits in the fused graph; edges are filled by clamping.
      f.push("deshake=rx=32:ry=32:edge=clamp");
      did.push("stabilize (deshake)");
    }
  }
  if (o.denoise) {
    f.push(`hqdn3d=${HQDN3D[o.denoise]}`);
    did.push(`denoise ${o.denoise}`);
  }
  if (o.sharpen) {
    f.push(`unsharp=5:5:${r4(o.sharpen * 1.5)}:5:5:0`);
    did.push(`sharpen ${o.sharpen}`);
  }
  if (f.length === 0) throw new ScreencastError("enhance changes nothing: give sharpen, denoise, stabilize or deinterlace.");
  return { video: f.join(","), summary: `enhance ${did.join(", ")}`, ...(detect && { detect }), ...(stabilize && { stabilize }) };
}
