/**
 * Thumbnails (#429): one frame, picked by sharpness and detail (or given),
 * optionally zoomed to a region, filled to a platform size, with a title and
 * subtitle in one of three looks, drawn by libass. Builders and the frame
 * score are pure.
 */
import { extname } from "node:path";
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { assText } from "./textScene.js";
import { escapeFilterPath } from "./fonts.js";
import { stillOutput } from "./paths.js";

export const THUMB_SIZES = { youtube: [1280, 720], square: [1080, 1080], vertical: [1080, 1920] } as const;
export const THUMB_STYLES = ["bold", "clean", "split"] as const;
/** YouTube's limit for a custom thumbnail. */
export const THUMB_MAX_BYTES = 2 * 1024 * 1024;
/** The small gray frame each candidate is scored on. */
export const SCORE_W = 160;
export const SCORE_H = 90;

export const thumbnailSchema = z
  .object({
    at: z.number().nonnegative().optional().describe("Second to use; default: the sharpest, most detailed frame."),
    title: z.string().max(120).optional(),
    subtitle: z.string().max(160).optional(),
    style: z.enum(THUMB_STYLES).optional(),
    size: z.enum(["youtube", "square", "vertical"]).optional(),
    focus: z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() }).optional(),
  })
  .describe("Write a titled thumbnail (1280x720 by default) instead of a sheet.");

export type ThumbnailOptions = z.infer<typeof thumbnailSchema>;

/**
 * How good a frame is as a thumbnail, from its gray pixels: detail (edge
 * energy) and contrast, zero for frames that are nearly black, white or
 * flat (a fade, a blank screen, the middle of a transition).
 */
export function frameScore(gray: Uint8Array, w = SCORE_W, h = SCORE_H): number {
  if (gray.length < w * h) return 0;
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < w * h; i++) {
    sum += gray[i]!;
    sq += gray[i]! * gray[i]!;
  }
  const n = w * h;
  const mean = sum / n;
  const sd = Math.sqrt(Math.max(0, sq / n - mean * mean));
  if (mean < 20 || mean > 240 || sd < 8) return 0;
  let edges = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      edges += Math.abs(4 * gray[i]! - gray[i - 1]! - gray[i + 1]! - gray[i - w]! - gray[i + w]!);
    }
  }
  return (edges / n) * (0.5 + Math.min(sd, 80) / 160);
}

/** Candidate times: evenly over the middle 90%, avoiding the first and last moments. */
export function thumbnailCandidates(durationSec: number, count = 24): number[] {
  const a = durationSec * 0.05;
  const span = durationSec * 0.9;
  return Array.from({ length: count }, (_, i) => Math.round((a + (span * (i + 0.5)) / count) * 1000) / 1000);
}

/** The .ass for a thumbnail's text on a W x H image. */
export function thumbnailAss(o: ThumbnailOptions, width: number, height: number): string | null {
  if (!o.title && !o.subtitle) return null;
  const style = o.style ?? "bold";
  const big = Math.round(height * (style === "bold" ? 0.13 : 0.1) * (width < height ? 0.7 : 1));
  const small = Math.round(big * 0.45);
  const outline = Math.round(height * (style === "bold" ? 0.012 : 0.006));
  const left = Math.round(width * 0.05);
  // bold: huge outlined text bottom left; clean: on a dark band at the bottom;
  // split: in a dark panel on the left.
  const [an, x, y] = style === "split" ? [4, left, Math.round(height / 2)] : [1, left, Math.round(height * 0.92)];
  const wrap = style === "split" ? `\\q0` : "";
  const text = [o.title ? `{\\fs${big}}${assText(o.title)}` : "", o.subtitle ? `{\\fs${small}\\b0}${assText(o.subtitle)}` : ""].filter(Boolean).join("\\N");
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, " +
      "ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: T,Inter,${big},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${outline},${Math.round(outline / 2)},${an},${left},${style === "split" ? Math.round(width * 0.55) : left},0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    `Dialogue: 0,0:00:00.00,0:00:10.00,T,,0,0,0,,{\\an${an}\\pos(${x},${y})${wrap}}${text}`,
    "",
  ].join("\n");
}

/** The thumbnail's ffmpeg args: one frame at `t`, focus crop, fill, look, text. */
export function buildThumbnailArgs(
  input: string,
  t: number,
  output: string,
  o: ThumbnailOptions,
  src: { width: number; height: number },
  assFile: string | null,
  fontsDir: string,
): string[] {
  const [W, H] = THUMB_SIZES[o.size ?? "youtube"];
  const f: string[] = [];
  if (o.focus) {
    const r = o.focus;
    if (r.x + r.width > src.width || r.y + r.height > src.height) {
      throw new ScreencastError(`focus ${r.width}x${r.height}+${r.x}+${r.y} is outside the ${src.width}x${src.height} video.`);
    }
    f.push(`crop=${Math.round(r.width)}:${Math.round(r.height)}:${Math.round(r.x)}:${Math.round(r.y)}`);
  }
  f.push(`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${W}:${H}`, "setsar=1");
  const style = o.style ?? "bold";
  if (assFile && style === "clean") f.push(`drawbox=x=0:y=ih*0.6:w=iw:h=ih*0.4:color=black@0.55:t=fill`);
  if (assFile && style === "split") f.push(`drawbox=x=0:y=0:w=iw*0.5:h=ih:color=black@0.65:t=fill`);
  if (assFile) f.push(`subtitles=filename=${escapeFilterPath(assFile)}:fontsdir=${escapeFilterPath(fontsDir)}`);
  const jpg = /\.jpe?g$/i.test(output);
  return ["-y", "-v", "error", "-ss", String(t), "-i", input, "-frames:v", "1", "-vf", f.join(","), ...(jpg ? ["-q:v", "3"] : []), ...stillOutput(output)];
}

/** Where the JPEG fallback of an over-size thumbnail goes: `output` with its
 * extension, whatever it is, replaced by .jpg. Null when `output` is a JPEG
 * already, so there is nothing to fall back to. Pure. */
export function jpegFallbackPath(output: string): string | null {
  if (/\.jpe?g$/i.test(output)) return null;
  const ext = extname(output);
  return `${ext ? output.slice(0, -ext.length) : output}.jpg`;
}
