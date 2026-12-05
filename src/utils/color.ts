/**
 * Color correction (#418): exposure, contrast, saturation, gamma, white
 * balance (color temperature), a .cube/.3dl LUT at a strength, auto-levels,
 * and a vignette, as one pipeline `color` step, optionally limited to a time
 * range. Presets fill in values the step does not set. Builders are pure
 * except checkLut, which reads the LUT file's header.
 */
import { existsSync, openSync, readSync, closeSync } from "node:fs";
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { escapeFilterPath } from "./fonts.js";

export const COLOR_PRESETS = ["vivid", "warm", "cool", "bw", "high_contrast_text"] as const;
export type ColorPreset = (typeof COLOR_PRESETS)[number];

export const colorOptionsSchema = {
  preset: z.enum(COLOR_PRESETS).optional(),
  exposure: z.number().min(-1).max(1).optional(),
  contrast: z.number().min(0).max(3).optional(),
  saturation: z.number().min(0).max(3).optional(),
  gamma: z.number().min(0.1).max(10).optional(),
  temperature: z.number().int().min(1000).max(40000).optional().describe("Kelvin; 6500 neutral, lower warmer."),
  lut: z.string().min(1).optional().describe(".cube or .3dl file."),
  lutStrength: z.number().min(0).max(1).optional(),
  auto: z.literal("levels").optional(),
  vignette: z.number().min(0).max(1).optional(),
  start: z.number().nonnegative().optional(),
  end: z.number().positive().optional(),
};

export interface ColorOptions {
  preset?: ColorPreset;
  exposure?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;
  temperature?: number;
  lut?: string;
  lutStrength?: number;
  auto?: "levels";
  vignette?: number;
  start?: number;
  end?: number;
}

const PRESETS: Record<ColorPreset, Partial<ColorOptions>> = {
  vivid: { saturation: 1.35, contrast: 1.08 },
  warm: { temperature: 5200, saturation: 1.05 },
  cool: { temperature: 8000 },
  bw: { saturation: 0, contrast: 1.1 },
  // Dark-theme text survives H.264 better with a little more contrast.
  high_contrast_text: { contrast: 1.2, gamma: 0.95 },
};

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** The LUT file exists and looks like one; returns its path. */
export function checkLut(path: string): string {
  if (!existsSync(path)) throw new ScreencastError(`LUT file not found: ${path}`);
  if (!/\.(cube|3dl)$/i.test(path)) throw new ScreencastError(`LUT must be a .cube or .3dl file: ${path}`);
  if (/\.cube$/i.test(path)) {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(8192);
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (!/^\s*LUT_3D_SIZE\s+\d+/m.test(buf.subarray(0, n).toString("latin1"))) {
        throw new ScreencastError(`${path} is not a 3D .cube LUT (no LUT_3D_SIZE line).`);
      }
    } finally {
      closeSync(fd);
    }
  }
  return path;
}

/** The color step's filter fragment for the current label, and what it does. */
export function colorParts(opts: ColorOptions, tag: string): { video: string; summary: string } {
  const o: ColorOptions = { ...(opts.preset ? PRESETS[opts.preset] : {}), ...stripUndefined(opts) };
  const f: string[] = [];
  const did: string[] = [];
  if (o.auto === "levels") {
    f.push("normalize=smoothing=24:independence=0");
    did.push("auto levels");
  }
  const eq: string[] = [];
  if (o.exposure !== undefined && o.exposure !== 0) eq.push(`brightness=${r3(o.exposure * 0.5)}`);
  if (o.contrast !== undefined && o.contrast !== 1) eq.push(`contrast=${o.contrast}`);
  if (o.saturation !== undefined && o.saturation !== 1) eq.push(`saturation=${o.saturation}`);
  if (o.gamma !== undefined && o.gamma !== 1) eq.push(`gamma=${o.gamma}`);
  if (eq.length > 0) {
    f.push(`eq=${eq.join(":")}`);
    did.push(eq.map((e) => e.replace("=", " ")).join(", "));
  }
  if (o.temperature !== undefined && o.temperature !== 6500) {
    f.push(`colortemperature=temperature=${o.temperature}`);
    did.push(`${o.temperature}K`);
  }
  let lut: string | null = null;
  // A LUT at strength 0 changes nothing, so it does not count as a change (#487).
  if (o.lut && o.lutStrength !== 0) {
    lut = `lut3d=file=${escapeFilterPath(o.lut)}`;
    did.push(`LUT${o.lutStrength !== undefined && o.lutStrength < 1 ? ` at ${Math.round(o.lutStrength * 100)}%` : ""}`);
  }
  if (o.vignette) did.push(`vignette ${o.vignette}`);
  if (f.length === 0 && !lut && !o.vignette) throw new ScreencastError("color changes nothing: give a preset or at least one adjustment.");

  const s = o.lutStrength ?? 1;
  // The LUT at a strength below 1 is blended over the frame before it.
  const lutPart = !lut ? "" : s >= 1 ? lut : `split[${tag}l0][${tag}l1];[${tag}l1]${lut}[${tag}l2];[${tag}l0][${tag}l2]blend=all_mode=normal:all_opacity=${s}`;
  const chain = [...f, ...(lutPart ? [lutPart] : []), ...(o.vignette ? [`vignette=a=${r3(0.15 + o.vignette * 0.85)}`] : [])].join(",");
  const timed = o.start !== undefined || o.end !== undefined;
  if (timed && o.start !== undefined && o.end !== undefined && o.end <= o.start) throw new ScreencastError("color end must be after start.");
  const label = `${opts.preset ? `${opts.preset}: ` : ""}${did.join(", ")}`;
  if (!timed) return { video: chain, summary: `color ${label}` };
  // Limited to a window: the corrected copy is laid over the frame only then.
  const win = `between(t,${o.start ?? 0},${o.end ?? 1e9})`;
  return {
    video: `split[${tag}o][${tag}c];[${tag}c]${chain}[${tag}cc];[${tag}o][${tag}cc]overlay=enable='${win}':format=auto`,
    summary: `color ${label} from ${o.start ?? 0}s${o.end !== undefined ? ` to ${o.end}s` : ""}`,
  };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
