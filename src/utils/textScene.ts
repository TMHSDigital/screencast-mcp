/**
 * Animated text (#423): lower thirds, caption bars, badges and big centred
 * titles, timed on the video and animated in (fade, slide, pop, typewriter,
 * word by word), written as an .ass script that libass draws in one
 * subtitles pass. Title cards with a subtitle or an animation use the same
 * generator. Pure.
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { qrSchema } from "./qr.js";

export const TEXT_PRESETS = ["lower_third", "caption_bar", "badge", "big_center", "plain"] as const;
export const TEXT_ANIMATIONS = ["none", "fade", "slide_up", "slide_left", "pop", "typewriter", "word_by_word"] as const;
export const MAX_TEXT_ITEMS = 30;
const MAX_ANIMATED_CHARS = 300;

export type TextPreset = (typeof TEXT_PRESETS)[number];
export type TextAnimation = (typeof TEXT_ANIMATIONS)[number];

export const textItemSchema = z.object({
  text: z.string().min(1).max(500),
  subtitle: z.string().max(300).optional(),
  preset: z.enum(TEXT_PRESETS).optional(),
  from: z.number().nonnegative().optional(),
  to: z.number().positive().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  animation: z.enum(TEXT_ANIMATIONS).optional(),
  color: z.string().optional(),
  bg: z.string().optional().describe("Box color, #rrggbb or #rrggbbaa; none for no box."),
  size: z.number().int().positive().optional(),
});

export type TextItem = z.infer<typeof textItemSchema>;

/** Title card options beyond plain text on a color (#423), shared by the
 * title_card tool and the pipeline step. */
export const titleCardExtras = {
  subtitle: z.string().max(300).optional(),
  animation: z.enum(TEXT_ANIMATIONS).optional(),
  bgTo: z.string().optional().describe("Gradient: bg at the top to this at the bottom."),
  bgImage: z.string().min(1).optional().describe("Background image file, filling the card."),
  qr: qrSchema.optional(),
};

/** #rrggbb or #rrggbbaa (aa = opacity) -> ASS &HAABBGGRR (AA = transparency). */
export function assColorA(hex: string): string {
  const m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})?$/.exec(hex);
  if (!m) throw new ScreencastError(`Color must be #rrggbb or #rrggbbaa, not "${hex}".`);
  const alpha = m[4] ? 255 - parseInt(m[4], 16) : 0;
  return `&H${alpha.toString(16).padStart(2, "0")}${m[3]}${m[2]}${m[1]}`.toUpperCase();
}

function assTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(cs / 360_000)}:${pad(Math.floor((cs % 360_000) / 6000))}:${pad(Math.floor((cs % 6000) / 100))}.${pad(cs % 100)}`;
}

/** Text safe in an ASS event: no override braces or backslashes; newlines as \N. */
export const assText = (s: string) => s.replace(/[{}\\]/g, "").replace(/\r?\n/g, "\\N");

interface Look {
  /** ASS numpad alignment. */
  an: number;
  /** Anchor point as fractions of the frame (or margins). */
  fx: number;
  fy: number;
  size: number;
  bold: boolean;
  box: string | null;
  anim: TextAnimation;
}

function look(preset: TextPreset): Omit<Look, "size"> & { sizeFrac: number } {
  switch (preset) {
    case "lower_third":
      return { an: 1, fx: 0.05, fy: 0.88, sizeFrac: 0.05, bold: true, box: "#1F6FEBE6", anim: "slide_left" };
    case "caption_bar":
      return { an: 2, fx: 0.5, fy: 0.92, sizeFrac: 0.045, bold: false, box: "#00000099", anim: "fade" };
    case "badge":
      return { an: 9, fx: 0.96, fy: 0.05, sizeFrac: 0.035, bold: true, box: "#E5534BFF", anim: "pop" };
    case "big_center":
      return { an: 5, fx: 0.5, fy: 0.5, sizeFrac: 0.09, bold: true, box: null, anim: "pop" };
    default:
      return { an: 7, fx: 0.05, fy: 0.05, sizeFrac: 0.05, bold: false, box: null, anim: "none" };
  }
}

/** The ASS header for a W x H frame: one style per item is set inline. */
function header(width: number, height: number, family = "Inter"): string[] {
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
    `Style: Box,${family},${Math.round(height * 0.05)},&H00FFFFFF,&H00FFFFFF,&H80000000,&H80000000,0,0,0,0,100,100,0,0,3,${Math.max(4, Math.round(height * 0.012))},0,7,0,0,0,1`,
    `Style: Plain,${family},${Math.round(height * 0.05)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(height * 0.004))},${Math.max(1, Math.round(height * 0.003))},7,0,0,0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
}

/**
 * Events for one text item from `start` to `end`: positioned by \pos (or
 * \move for slides), styled inline, animated by tags or, for typewriter and
 * word by word, by one event per step with the rest kept invisible so the
 * layout does not jump.
 */
function itemEvents(it: TextItem, start: number, end: number, width: number, height: number): string[] {
  const preset = it.preset ?? "plain";
  const lk = look(preset);
  const size = it.size ?? Math.round(height * lk.sizeFrac);
  const anim = it.animation ?? lk.anim;
  const x = Math.round(it.x ?? width * lk.fx);
  const y = Math.round(it.y ?? height * lk.fy);
  const boxHex = it.bg === "none" ? null : (it.bg ?? lk.box);
  const style = boxHex ? "Box" : "Plain";
  const tags: string[] = [`\\an${lk.an}`, `\\fs${size}`, `\\b${lk.bold ? 1 : 0}`];
  if (it.color) tags.push(`\\1c${assColorA(it.color)}`);
  if (boxHex) {
    const c = assColorA(boxHex);
    tags.push(`\\3c${c}`, `\\3a&H${c.slice(2, 4)}&`, `\\bord${Math.max(4, Math.round(size * 0.35))}`);
  }
  const inMs = Math.round(Math.min(400, ((end - start) * 1000) / 4));
  if (anim === "slide_up") tags.push(`\\move(${x},${y + Math.round(height * 0.05)},${x},${y},0,${inMs})`, `\\fad(${inMs},${inMs})`);
  else if (anim === "slide_left") tags.push(`\\move(${x - Math.round(width * 0.25)},${y},${x},${y},0,${inMs})`, `\\fad(${inMs},${inMs})`);
  else tags.push(`\\pos(${x},${y})`);
  if (anim === "fade" || anim === "typewriter" || anim === "word_by_word") tags.push(`\\fad(${Math.min(inMs, 200)},${inMs})`);
  if (anim === "pop") tags.push(`\\fscx60\\fscy60\\t(0,${Math.min(inMs, 220)},\\fscx100\\fscy100)`, `\\fad(${Math.min(inMs, 150)},${inMs})`);
  const sub = it.subtitle ? `\\N{\\fs${Math.round(size * 0.62)}\\b0}${assText(it.subtitle)}` : "";
  const ev = (a: number, b: number, body: string) => `Dialogue: 0,${assTime(a)},${assTime(b)},${style},,0,0,0,,{${tags.join("")}}${body}`;
  const text = assText(it.text);
  if (anim !== "typewriter" && anim !== "word_by_word") return [ev(start, end, text + sub)];
  // Reveal over at most 40% of the item's time, capped at 2.5 s.
  const units = anim === "typewriter" ? [...it.text.replace(/\r?\n/g, "\n")] : it.text.split(/(?<=\s)/);
  if (units.length > MAX_ANIMATED_CHARS) throw new ScreencastError(`${anim} handles at most ${MAX_ANIMATED_CHARS} ${anim === "typewriter" ? "characters" : "words"}.`);
  const reveal = Math.min(2.5, (end - start) * 0.4);
  const step = reveal / units.length;
  const out: string[] = [];
  for (let k = 1; k <= units.length; k++) {
    const a = start + (k - 1) * step;
    const b = k === units.length ? end : start + k * step;
    const shown = assText(units.slice(0, k).join(""));
    const hidden = assText(units.slice(k).join(""));
    out.push(ev(a, b, `${shown}${hidden ? `{\\alpha&HFF&}${hidden}` : ""}${k === units.length ? sub : ""}`));
  }
  return out;
}

/** The .ass script for timed text items on a W x H video `dur` long. */
export function buildTextAss(items: readonly TextItem[], width: number, height: number, dur: number | null, family?: string): string {
  if (items.length === 0) throw new ScreencastError("text needs at least one item.");
  if (items.length > MAX_TEXT_ITEMS) throw new ScreencastError(`At most ${MAX_TEXT_ITEMS} text items per step.`);
  const events = items.flatMap((it, i) => {
    const start = it.from ?? 0;
    const end = it.to ?? dur ?? start + 5;
    if (!(end > start)) throw new ScreencastError(`text item ${i + 1}: to must be after from.`);
    return itemEvents(it, start, end, width, height);
  });
  return [...header(width, height, family), ...events, ""].join("\n");
}

/** The ffmpeg color names a libass card understands, as #rrggbb. */
const ASS_NAMED: Record<string, string> = {
  black: "#000000", white: "#FFFFFF", red: "#FF0000", green: "#008000", lime: "#00FF00", blue: "#0000FF",
  yellow: "#FFFF00", cyan: "#00FFFF", aqua: "#00FFFF", magenta: "#FF00FF", fuchsia: "#FF00FF",
  gray: "#808080", grey: "#808080", silver: "#C0C0C0", orange: "#FFA500", purple: "#800080",
  pink: "#FFC0CB", navy: "#000080", teal: "#008080", maroon: "#800000", olive: "#808000",
};

/** An ffmpeg color (#rrggbb[aa], 0xrrggbb[aa], a common name, any of them
 * with @alpha) as the #rrggbb[aa] the .ass path takes (#487). Throws for a
 * name it does not know, rather than draw the text white. Pure. */
export function assHex(color: string): string {
  const [base = "", alphaPart] = color.split("@");
  const hex = ASS_NAMED[base.toLowerCase()] ?? (/^(?:#|0x)([0-9a-f]{6}(?:[0-9a-f]{2})?)$/i.exec(base)?.[1] ? `#${base.replace(/^(#|0x)/i, "")}` : null);
  if (!hex) {
    throw new ScreencastError(
      `fontColor "${color}" cannot be drawn with a subtitle or animation.`,
      "Use #rrggbb (or a common name such as white, black, red, yellow), optionally with @alpha.",
    );
  }
  if (alphaPart === undefined) return hex;
  const a = Number(alphaPart);
  if (!(a >= 0 && a <= 1)) throw new ScreencastError(`fontColor "${color}": alpha must be between 0 and 1.`);
  return `${hex.slice(0, 7)}${Math.round(a * 255).toString(16).padStart(2, "0").toUpperCase()}`;
}

/** A title card drawn as one text item filling its length (#423). */
export function titleAss(
  card: { text: string; subtitle?: string; animation?: TextAnimation; fontColor?: string; fontSize: number },
  width: number,
  height: number,
  duration: number,
): string {
  const color = card.fontColor ? assHex(card.fontColor) : undefined;
  return buildTextAss(
    [{ text: card.text, ...(card.subtitle && { subtitle: card.subtitle }), preset: "big_center", animation: card.animation ?? "fade", size: card.fontSize, bg: "none", ...(color && { color }) }],
    width,
    height,
    duration,
  );
}
