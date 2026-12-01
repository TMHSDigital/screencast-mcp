/**
 * Transform and enhance (#419): rotate by quarter turns, mirror, straighten
 * by a small angle (zoomed in just enough to hide the corners), and clean-up
 * filters: sharpen, video denoise, stabilize, deinterlace. Pure builders.
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";

export const VIDEO_DENOISE = ["light", "medium", "strong"] as const;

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

/** The enhance step's filters, in a sensible order: deinterlace, stabilize, denoise, sharpen. */
export function enhanceParts(o: EnhanceOptions): { video: string; summary: string } {
  const f: string[] = [];
  const did: string[] = [];
  if (o.deinterlace) {
    f.push("bwdif=mode=send_frame");
    did.push("deinterlace");
  }
  if (o.stabilize) {
    // One pass, so it fits in the fused graph; edges are filled by clamping.
    f.push("deshake=rx=32:ry=32:edge=clamp");
    did.push("stabilize (deshake)");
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
  return { video: f.join(","), summary: `enhance ${did.join(", ")}` };
}
