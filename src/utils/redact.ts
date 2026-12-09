/**
 * The redaction engine behind redact_region and the pipeline's redact step:
 * region checks, the box, blur and pixelate styles, motion tracking, and the
 * ffmpeg arguments (#501: split from media.ts).
 */
import { extname } from "node:path";
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { encodeTail } from "./encode.js";
import { enableExpr } from "./expr.js";
import { maxGrow, pathExpr, type PathPoint } from "./track.js";
import { isStillImage, stillOutput } from "./paths.js";
import { requireNonNegativeInt, requirePositiveInt, validateColor } from "./validate.js";
import { assertEditContainer, editOutputExt } from "./container.js";

// --- Phase 2 safety redaction ---------------------------------------------
//
// redact_region covers DECLARED rectangles. It is not automatic secret
// detection. The default style is a solid box: a filled rectangle is
// irreversible, where a blur or a mosaic can be partially recovered, so for an
// actual secret the solid box is the safe choice. Regions are bounds-checked
// against the real frame so an off-frame typo fails loudly instead of leaving
// the secret visible.

export const REDACT_STYLES = ["box", "blur", "pixelate"] as const;
export type RedactStyle = (typeof REDACT_STYLES)[number];

export interface RedactRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  start?: number;
  end?: number;
  /** Follow the region as it moves (#427). */
  track?: "motion";
  /** Where a tracked region's top-left is over time, filled in by tracking. */
  path?: PathPoint[];
}

interface NormalizedRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  enable: string;
  /** Position expressions in t for a tracked region, else the numbers. */
  xe: string;
  ye: string;
}

/** Validate each region against the frame, then apply an optional pad (dilation)
 * clamped to the frame edges. The unpadded region is what gets bounds-checked,
 * so a clearly off-frame request is rejected before any padding math. */
function normalizeRegions(
  regions: RedactRegion[],
  pad: number,
  dims?: { width: number | null; height: number | null },
): NormalizedRegion[] {
  return regions.map((r, i) => {
    const x0 = requireNonNegativeInt(r.x, `region[${i}] x`);
    const y0 = requireNonNegativeInt(r.y, `region[${i}] y`);
    const w0 = requirePositiveInt(r.width, `region[${i}] width`);
    const h0 = requirePositiveInt(r.height, `region[${i}] height`);
    if (dims && dims.width != null && dims.height != null) {
      if (x0 + w0 > dims.width || y0 + h0 > dims.height) {
        throw new ScreencastError(
          `region[${i}] ${w0}x${h0}+${x0}+${y0} falls outside the ` +
            `${dims.width}x${dims.height} frame.`,
        );
      }
    }
    if (r.path && r.path.length > 0) {
      // A tracked box (#427): a fixed size (grown by the pad and by however
      // far the track was ever lost), moving along the path within the frame.
      const g = pad + maxGrow(r.path);
      const fw = dims?.width ?? 100_000;
      const fh = dims?.height ?? 100_000;
      const w = Math.min(fw, w0 + 2 * g);
      const h = Math.min(fh, h0 + 2 * g);
      return {
        x: Math.max(0, x0 - g),
        y: Math.max(0, y0 - g),
        w,
        h,
        enable: enableExpr(r.start, r.end),
        xe: pathExpr(r.path, "x", 0, fw - w, -g),
        ye: pathExpr(r.path, "y", 0, fh - h, -g),
      };
    }
    const x = Math.max(0, x0 - pad);
    const y = Math.max(0, y0 - pad);
    let right = x0 + w0 + pad;
    let bottom = y0 + h0 + pad;
    if (dims && dims.width != null) right = Math.min(right, dims.width);
    if (dims && dims.height != null) bottom = Math.min(bottom, dims.height);
    return { x, y, w: right - x, h: bottom - y, enable: enableExpr(r.start, r.end), xe: String(x), ye: String(y) };
  });
}

/** Smallest blur radius in px, where the region allows it (#204). */
export const MIN_BLUR_RADIUS = 8;
/** Times the box blur is applied: three passes approach a Gaussian, so the
 * blur is several times stronger than its radius suggests. */
export const BLUR_PASSES = 3;
/** Smallest pixelate block in px: about two characters of UI text (#204). */
export const MIN_PIXEL_BLOCK = 16;

/** boxblur settings for a region: a radius of at least MIN_BLUR_RADIUS (a
 * thin text line used to get 4, which stayed readable), applied BLUR_PASSES
 * times. A radius must be under half the plane's smaller side (FFmpeg 8.1.3
 * made that strict: a 4 px side allows 1, not 2), and the yuv420p chroma
 * plane is half the size, so it gets its own radius (#188). */
export function blurRadius(r: { w: number; h: number }): string {
  const m = Math.min(r.w, r.h);
  const maxRadius = (side: number) => Math.max(0, Math.floor((side - 1) / 2));
  const lr = Math.min(maxRadius(m), Math.max(MIN_BLUR_RADIUS, Math.min(20, Math.floor(m / 4))));
  const cr = Math.min(lr, maxRadius(Math.ceil(m / 2)));
  return `lr=${lr}:lp=${BLUR_PASSES}:cr=${cr}:cp=${BLUR_PASSES}`;
}

/** The pixelate filter for a region: square blocks of at least
 * MIN_PIXEL_BLOCK px (and at most 16 across the longer side), instead of 16
 * across whatever the width was, which left a 64 px secret in 4 px blocks. */
export function pixelateFilter(r: { w: number; h: number }): string {
  const block = Math.max(MIN_PIXEL_BLOCK, Math.ceil(Math.max(r.w, r.h) / 16));
  const cols = Math.max(1, Math.round(r.w / block));
  const rows = Math.max(1, Math.round(r.h / block));
  return `scale=${cols}:${rows}:flags=area,scale=${r.w}:${r.h}:flags=neighbor`;
}

export interface RedactOptions {
  style?: RedactStyle;
  pad?: number;
  color?: string;
}

/** Filter steps that redact regions of the stream labelled `input` (e.g.
 * "[0:v]"); labels are prefixed with `tag` so several can share one graph.
 * Returns the steps and the output label. Shared by redact_region and pipeline. */
export function redactSteps(
  regions: RedactRegion[],
  opts: RedactOptions,
  dims: { width: number | null; height: number | null } | undefined,
  input: string,
  tag: string,
): { steps: string[]; out: string } {
  if (regions.length === 0) {
    throw new ScreencastError("redact_region requires at least one region.");
  }
  const style = opts.style ?? "box";
  const pad = opts.pad ?? 0;
  if (!Number.isInteger(pad) || pad < 0) {
    throw new ScreencastError("pad must be a non-negative integer.");
  }
  const color = validateColor(opts.color ?? "black", "color");
  const rs = normalizeRegions(regions, pad, dims);

  if (style === "box") {
    // drawbox has no clock, so a tracked box (#427) is a solid patch laid on
    // with overlay, whose position can follow t.
    if (rs.some((r) => r.xe !== String(r.x) || r.ye !== String(r.y))) {
      const steps: string[] = [];
      let prev = input;
      rs.forEach((r, i) => {
        const en = r.enable ? `:enable='${r.enable}'` : "";
        const out = i === rs.length - 1 ? `[${tag}out]` : `[${tag}k${i}]`;
        steps.push(`color=c=${color}:s=${r.w}x${r.h}[${tag}p${i}]`, `${prev}[${tag}p${i}]overlay=x='${r.xe}':y='${r.ye}':eval=frame:shortest=1${en}${out}`);
        prev = out;
      });
      return { steps, out: `[${tag}out]` };
    }
    const boxes = rs
      .map((r) => {
        const en = r.enable ? `:enable='${r.enable}'` : "";
        return `drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=${color}:t=fill${en}`;
      })
      .join(",");
    return { steps: [`${input}${boxes}[${tag}out]`], out: `[${tag}out]` };
  }

  // blur / pixelate: split the source, soften each cropped region, then overlay
  // the softened patches back over the base in order.
  const n = rs.length;
  const steps: string[] = [];
  const splitOuts = [`${tag}base`, ...rs.map((_, i) => `${tag}s${i}`)];
  steps.push(`${input}split=${n + 1}[${splitOuts.join("][")}]`);
  rs.forEach((r, i) => {
    const crop = r.xe === String(r.x) && r.ye === String(r.y) ? `crop=${r.w}:${r.h}:${r.x}:${r.y}` : `crop=w=${r.w}:h=${r.h}:x='${r.xe}':y='${r.ye}'`;
    // boxblur supports timeline editing: outside the region's window it
    // passes the crop through, which the overlay below also skips (#498).
    const soften =
      style === "blur"
        ? `boxblur=${blurRadius(r)}${r.enable ? `:enable='${r.enable}'` : ""}`
        : pixelateFilter(r);
    steps.push(`[${tag}s${i}]${crop},${soften}[${tag}b${i}]`);
  });
  let prev = `${tag}base`;
  rs.forEach((r, i) => {
    const en = r.enable ? `:enable='${r.enable}'` : "";
    const out = i === n - 1 ? `${tag}out` : `${tag}c${i}`;
    const at = r.xe === String(r.x) && r.ye === String(r.y) ? `${r.x}:${r.y}` : `x='${r.xe}':y='${r.ye}':eval=frame`;
    steps.push(`[${prev}][${tag}b${i}]overlay=${at}${en}[${out}]`);
    prev = `${tag}c${i}`;
  });
  return { steps, out: `[${tag}out]` };
}

/** For an edit tool that takes a video or a still (#319): whether `input` is
 * a still image, and the default output extension. A still writes an image
 * (a .jpg input keeps .jpg, anything else becomes .png); a video keeps the
 * usual container rules. */
export function stillEdit(input: string, output?: string): { still: boolean; ext: string } {
  if (!isStillImage(input)) {
    assertEditContainer(output);
    return { still: false, ext: editOutputExt(input) };
  }
  if (output && !isStillImage(output)) {
    throw new ScreencastError("An image input writes an image: give the output a .png or .jpg extension.");
  }
  return { still: true, ext: /\.jpe?g$/i.test(input) ? extname(input).toLowerCase() : ".png" };
}

/** Redact declared rectangles. `box` (default) draws an irreversible solid fill;
 * `blur` and `pixelate` composite a softened crop back over each region. With
 * `still`, the input is one image: time ranges are ignored and one image is
 * written (#319). */
export function buildRedactArgs(
  input: string,
  output: string,
  regions: RedactRegion[],
  opts: RedactOptions = {},
  dims?: { width: number | null; height: number | null },
  still = false,
): string[] {
  const rs = still ? regions.map(({ start: _s, end: _e, ...r }) => r) : regions;
  const { steps, out } = redactSteps(rs, opts, dims, "[0:v]", "");
  if (still) {
    return ["-y", "-i", input, "-filter_complex", steps.join(";"), "-map", out, "-frames:v", "1", ...stillOutput(output)];
  }
  // A crisp re-encode keeps the redaction edges sharp.
  const [chain] = steps;
  if ((opts.style ?? "box") === "box" && chain !== undefined && steps.length === 1) {
    // One linear chain: a plain -vf, without the graph labels.
    const vf = chain.slice("[0:v]".length, -out.length);
    return ["-y", "-i", input, "-vf", vf, ...encodeTail({ quality: "high", audio: "copy" }), output];
  }
  return [
    "-y", "-i", input,
    "-filter_complex", steps.join(";"),
    "-map", out, "-map", "0:a?",
    ...encodeTail({ quality: "high", audio: "copy" }),
    output,
  ];
}

/** One rectangle to redact; shared with pipeline. */
export const redactRegionSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  start: z.number().nonnegative().optional(),
  end: z.number().positive().optional(),
  track: z.literal("motion").optional().describe("Follow it as it moves (scrolls, drags) from start."),
});
