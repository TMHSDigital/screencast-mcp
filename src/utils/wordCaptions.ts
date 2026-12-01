/**
 * Word-by-word captions (#424): the current word highlighted (karaoke, box),
 * popped in (pop), or shown alone (word), a few words at a time, as an .ass
 * script that libass renders in the one subtitles pass burn_subtitles already
 * uses. Word timing comes from a word-level transcript (transcribe words:
 * true); a line-level SRT is split into words timed by their length. Pure.
 */
import { z } from "zod";
import type { Cue } from "./captions.js";
import { ScreencastError } from "./errors.js";

export const WORD_STYLES = ["karaoke", "pop", "word", "box"] as const;
export type WordStyle = (typeof WORD_STYLES)[number];
export const CAPTION_POSITIONS = ["bottom", "middle", "top"] as const;

export const wordCaptionFields = {
  maxWords: z.number().int().min(1).max(8).optional(),
  position: z.enum(CAPTION_POSITIONS).optional(),
  highlightColor: z.string().optional(),
  uppercase: z.boolean().optional(),
};

export interface WordCaptionOptions {
  maxWords?: number;
  position?: (typeof CAPTION_POSITIONS)[number];
  highlightColor?: string;
  uppercase?: boolean;
}

export const isWordStyle = (s: string | null | undefined): s is WordStyle => !!s && (WORD_STYLES as readonly string[]).includes(s);

/** A pause this long starts a new group of words. */
const PAUSE_SEC = 0.6;
/** How long the last group lingers after its last word. */
const LINGER_SEC = 0.4;

export interface Word {
  start: number;
  end: number;
  text: string;
}

/** Words with times: word-level cues as they are; longer cues split, each
 * word given a share of the cue by its length. */
export function cuesToWords(cues: readonly Cue[]): Word[] {
  const out: Word[] = [];
  for (const c of cues) {
    const parts = c.text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
    if (parts.length === 0) continue;
    const total = parts.reduce((s, p) => s + p.length + 1, 0);
    let t = c.start;
    for (const p of parts) {
      const d = ((c.end - c.start) * (p.length + 1)) / total;
      out.push({ start: t, end: t + d, text: p });
      t += d;
    }
  }
  return out;
}

/** Groups of at most `maxWords`, broken at pauses and sentence ends. */
export function groupWords(words: readonly Word[], maxWords: number): Word[][] {
  const groups: Word[][] = [];
  let cur: Word[] = [];
  for (const w of words) {
    const prev = cur.at(-1);
    if (cur.length > 0 && (cur.length >= maxWords || w.start - prev!.end > PAUSE_SEC || /[.!?]$/.test(prev!.text))) {
      groups.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

/** #rrggbb -> ASS &H00BBGGRR. */
export function assColor(hex: string): string {
  const m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) throw new ScreencastError(`highlightColor must be #rrggbb, not "${hex}".`);
  return `&H00${m[3]}${m[2]}${m[1]}`.toUpperCase();
}

function assTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(cs / 360_000)}:${pad(Math.floor((cs % 360_000) / 6000))}:${pad(Math.floor((cs % 6000) / 100))}.${pad(cs % 100)}`;
}

/** Text safe inside an ASS event: no override braces or backslashes. */
const clean = (s: string) => s.replace(/[{}\\]/g, "");

/**
 * The .ass script for word-level captions on a W x H video. Returns the
 * script and the groups (as cues) for a sidecar .srt.
 */
export function buildWordAss(
  cues: readonly Cue[],
  width: number,
  height: number,
  style: WordStyle,
  o: WordCaptionOptions = {},
): { ass: string; lines: Cue[] } {
  const words = cuesToWords(cues).map((w) => ({ ...w, text: clean(o.uppercase ? w.text.toUpperCase() : w.text) })).filter((w) => w.text);
  const maxWords = style === "word" ? 1 : (o.maxWords ?? 3);
  const groups = groupWords(words, maxWords);
  const hl = assColor(o.highlightColor ?? "#FFD400");
  const big = style === "word" || style === "pop";
  const fs = Math.round(height * (big ? 0.085 : 0.065));
  const outline = Math.max(2, Math.round(height * 0.004));
  const align = { bottom: 2, middle: 5, top: 8 }[o.position ?? "bottom"];
  const mv = Math.round(height * 0.09);
  const margin = Math.round(width * 0.06);
  const header = [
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
    // Karaoke fills from SecondaryColour (not yet sung) to PrimaryColour.
    `Style: Default,Inter,${fs},${style === "karaoke" ? hl : "&H00FFFFFF"},&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${outline},${Math.round(outline / 2)},${align},${margin},${margin},${mv},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const events: string[] = [];
  const lines: Cue[] = [];
  const dialogue = (a: number, b: number, text: string) => {
    if (b - a >= 0.01) events.push(`Dialogue: 0,${assTime(a)},${assTime(b)},Default,,0,0,0,,${text}`);
  };
  const current = (w: string) => {
    if (style === "box") return `{\\c&H00101010&\\3c${hl}\\bord${Math.round(height * 0.014)}}${w}{\\r}`;
    if (style === "pop") return `{\\c${hl}\\fscx118\\fscy118\\t(0,120,\\fscx100\\fscy100)}${w}{\\r}`;
    return `{\\c${hl}}${w}{\\r}`;
  };
  groups.forEach((g, gi) => {
    const next = groups[gi + 1];
    const start = g[0]!.start;
    const end = Math.min(g.at(-1)!.end + LINGER_SEC, next ? next[0]!.start : Infinity);
    lines.push({ start, end, text: g.map((w) => w.text).join(" ") });
    if (style === "karaoke") {
      const parts = g.map((w, i) => {
        const until = i + 1 < g.length ? g[i + 1]!.start : w.end;
        return `{\\k${Math.max(1, Math.round((until - w.start) * 100))}}${w.text}`;
      });
      dialogue(start, end, parts.join(" "));
      return;
    }
    if (style === "word") {
      dialogue(start, end, `{\\fscx118\\fscy118\\t(0,120,\\fscx100\\fscy100)}${g[0]!.text}`);
      return;
    }
    g.forEach((w, i) => {
      const until = i + 1 < g.length ? g[i + 1]!.start : end;
      dialogue(w.start, until, g.map((x, k) => (k === i ? current(x.text) : x.text)).join(" "));
    });
  });
  return { ass: [...header, ...events, ""].join("\n"), lines };
}
