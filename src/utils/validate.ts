/**
 * Validators for string parameters that flow into ffmpeg filtergraphs.
 *
 * Args are passed as discrete spawn array elements (no shell), so this is not a
 * security boundary. The point is a clean, actionable error: a stray colon or a
 * typo'd transition name would otherwise corrupt the filtergraph and surface as
 * a cryptic ffmpeg parse failure. ffmpeg still validates the actual color/value;
 * these only reject input that cannot be a valid token.
 */
import { ScreencastError } from "./errors.js";

/** xfade transition names are lowercase letters only. This is version
 * independent (it does not couple to a specific ffmpeg's transition list) while
 * still catching typos with separators/spaces and filtergraph metacharacters. */
export function validateTransition(name: string): string {
  if (!/^[a-z]+$/.test(name)) {
    throw new ScreencastError(
      `Invalid transition "${name}". Use a lowercase xfade name such as ` +
        `fade, dissolve, wipeleft, wiperight, slideup, or circleopen.`,
    );
  }
  return name;
}

/** Reject an odd output dimension with a clear message instead of letting
 * libx264 + yuv420p fail with a cryptic "not divisible by 2" tail. Used by the
 * re-encode builders where the caller asked for an exact size (scale, crop,
 * xfade_transition, assemble_highlights, title_card); the capture path rounds
 * down instead because there the size comes from screen geometry. */
export function validateEvenDimension(value: number, label: string): number {
  if (value % 2 !== 0) {
    throw new ScreencastError(
      `${label} must be even, got ${value}: H.264 output with yuv420p cannot ` +
        `encode odd dimensions. Use ${value - 1} or ${value + 1}.`,
    );
  }
  return value;
}

// Characters that would break out of a filtergraph option value.
const COLOR_META = /[:,;=[\]'"\\\s]/;

/** Reject a color containing filtergraph metacharacters or whitespace. Accepts
 * a color name, a hex value (#RRGGBB / #RRGGBBAA), or name@alpha; ffmpeg
 * validates the actual color. */
export function validateColor(value: string, label = "color"): string {
  if (value.length === 0 || COLOR_META.test(value)) {
    throw new ScreencastError(
      `Invalid ${label} "${value}". Use a color name (black, white, red), a hex ` +
        `value (#RRGGBB or #RRGGBBAA), or name@alpha (e.g. white@0.5).`,
    );
  }
  return value;
}

/** A finite number above zero, or an error naming `label`. */
export function validatePositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ScreencastError(`${label} must be a positive number.`);
  }
  return value;
}

/** A whole number, zero or more. */
export function requireNonNegativeInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new ScreencastError(`${label} must be a non-negative integer.`);
  }
  return value;
}

/** A whole number above zero. */
export function requirePositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ScreencastError(`${label} must be a positive integer.`);
  }
  return value;
}
