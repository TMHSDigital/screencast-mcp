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

/** Every color name ffmpeg knows (libavutil's table, lower-cased), plus its
 * two names for a random color. Each was checked against FFmpeg 8.1. */
const COLOR_NAMES: ReadonlySet<string> = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet " +
    "brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan " +
    "darkblue darkcyan darkgoldenrod darkgray darkgreen darkkhaki darkmagenta darkolivegreen " +
    "darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkturquoise " +
    "darkviolet deeppink deepskyblue dimgray dodgerblue firebrick floralwhite forestgreen fuchsia " +
    "gainsboro ghostwhite gold goldenrod gray green greenyellow honeydew hotpink indianred indigo " +
    "ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan " +
    "lightgoldenrodyellow lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue " +
    "lightslategray lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine " +
    "mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen " +
    "mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy " +
    "oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise " +
    "palevioletred papayawhip peachpuff peru pink plum powderblue purple red rosybrown royalblue " +
    "saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray snow " +
    "springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow " +
    "yellowgreen random bikeshed"
  ).split(" "),
);
const HEX_COLOR = /^(?:#|0x)[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
// 0 to 1 as a decimal, or one hex byte.
const COLOR_ALPHA = /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+|0x[0-9a-f]{2})$/i;

/**
 * The one color check (#501): a name ffmpeg knows, or a hex value (#RRGGBB,
 * #RRGGBBAA, or the same with 0x), each optionally followed by @alpha
 * (white@0.5). Anything else is refused here, with the reason, instead of
 * failing inside ffmpeg mid-render; nothing that passes can break out of a
 * filtergraph option. `alpha: false` refuses the @alpha part, for a color
 * that is matched rather than drawn (a chroma key). Returns the value as given.
 */
export function validateColor(value: string, label = "color", opts: { alpha?: boolean } = {}): string {
  const how = "Use a color name (black, white, red), a hex value (#RRGGBB or #RRGGBBAA), or either with @alpha (e.g. white@0.5).";
  const at = value.indexOf("@");
  const base = at === -1 ? value : value.slice(0, at);
  const alpha = at === -1 ? null : value.slice(at + 1);
  if (!HEX_COLOR.test(base)) {
    const name = base.toLowerCase();
    if (!/^[a-z]+$/.test(name)) throw new ScreencastError(`Invalid ${label} "${value}". ${how}`);
    if (!COLOR_NAMES.has(name)) {
      const gray = name.replace("grey", "gray");
      const hint = gray !== name && COLOR_NAMES.has(gray) ? ` ffmpeg spells it "${gray}".` : "";
      throw new ScreencastError(`Invalid ${label} "${value}": not a color name ffmpeg knows.${hint} ${how}`);
    }
  }
  if (alpha !== null) {
    if (opts.alpha === false) throw new ScreencastError(`Invalid ${label} "${value}": this color takes no @alpha.`);
    if (!COLOR_ALPHA.test(alpha)) throw new ScreencastError(`Invalid ${label} "${value}": the alpha after @ is 0 to 1 (e.g. 0.5). ${how}`);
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
