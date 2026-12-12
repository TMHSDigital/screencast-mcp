/**
 * bug_report (#198): the pure half of turning a recording into a paste-ready
 * repro package. The tool (src/tools/bugReport.ts) runs ffmpeg and OCR; this
 * module picks the clip window, turns the input event log into numbered
 * steps, merges the secret scan's redaction boxes, pulls error text out of
 * the OCR'd frames (with any secret in it masked), and writes report.md.
 *
 * Everything here is pure, so it is unit-tested without ffmpeg or Windows.
 */
import { ScreencastError } from "./errors.js";
import { markerTime, type Marker } from "./chapters.js";
import { findMatches, normalizeForMatch, type OcrLine } from "./ocr.js";
import { maskSecrets } from "./secrets.js";
import type { TimedRect } from "./ocrScan.js";
import { formatTimecode } from "./sheet.js";
import type { ReproStep } from "./steps.js";
import { summarizePerf, type PerfSample } from "./perf.js";
import { r3 } from "./num.js";
import { fencedLine, mdText } from "./markdown.js";

/** Seconds of the recording's end the clip keeps by default. */
export const DEFAULT_CLIP_SEC = 30;
export const MAX_CLIP_SEC = 600;
/** Default secret-scan interval, in seconds. */
export const DEFAULT_SCAN_EVERY_SEC = 1;
/** Steps written to the report at most; the rest are counted. */
export const MAX_STEPS = 100;
/** Distinct error lines kept at most. */
export const MAX_ERROR_LINES = 20;

/** The file names written into the report folder. */
export const REPORT_FILES = {
  markdown: "report.md",
  json: "report.json",
  clip: "clip.mp4",
  contactSheet: "contact-sheet.png",
  gif: (format: "gif" | "webp") => `repro.${format}`,
} as const;

/** Seconds kept before and after a marker (#402). */
export const DEFAULT_MARKER_BEFORE_SEC = 20;
export const DEFAULT_MARKER_AFTER_SEC = 10;

/** start/end around a marker (#402): the named one, or the recording's only
 * marker when no window was asked for (with a note saying so). Null leaves
 * the window to clipWindow. Pure. */
export function markerWindow(
  markers: readonly Marker[],
  opts: { start?: number; end?: number; clipSec?: number; marker?: string; before?: number; after?: number },
): { start: number; end: number; note?: string } | null {
  const around = (t: number) => ({
    start: Math.max(0, t - (opts.before ?? DEFAULT_MARKER_BEFORE_SEC)),
    end: t + (opts.after ?? DEFAULT_MARKER_AFTER_SEC),
  });
  if (opts.marker !== undefined) {
    if (opts.start !== undefined || opts.end !== undefined) throw new ScreencastError("Give marker or start/end, not both.");
    return around(markerTime(markers, opts.marker));
  }
  if (opts.before !== undefined || opts.after !== undefined) throw new ScreencastError("before and after go with marker.");
  const only = markers.length === 1 ? markers[0] : undefined;
  if (!only || opts.start !== undefined || opts.end !== undefined || opts.clipSec !== undefined) return null;
  return { ...around(only.t), note: `Clipped around the recording's only marker, "${only.label}" at ${r3(only.t)}s; pass start/end for another window.` };
}

/** The part of the recording the clip keeps: start..end when given, else the
 * last `clipSec` seconds (the failure is usually at the end). Pure. */
export function clipWindow(
  durationSec: number,
  opts: { start?: number; end?: number; clipSec?: number } = {},
): { start: number; end: number } {
  if (!(durationSec > 0)) throw new ScreencastError("Could not read the recording's duration.");
  const end = Math.min(opts.end ?? durationSec, durationSec);
  const clipSec = opts.clipSec ?? DEFAULT_CLIP_SEC;
  const start = opts.start ?? Math.max(0, end - clipSec);
  if (start >= durationSec) {
    throw new ScreencastError(`start ${start}s is past the end of the ${r3(durationSec)}s recording.`);
  }
  if (!(end > start)) throw new ScreencastError("end must be after start.");
  if (end - start > MAX_CLIP_SEC) {
    throw new ScreencastError(`The clip would be ${r3(end - start)}s; at most ${MAX_CLIP_SEC}s. Narrow start/end.`);
  }
  return { start: r3(start), end: r3(end) };
}

// The step builder is shared with step_guide (#172); re-exported so callers keep importing it from here.
export { reconstructSteps, type ReproStep, type StepAction } from "./steps.js";

/** True when two rectangles overlap by at least half of the smaller one. */
function mostlyOverlap(a: TimedRect, b: TimedRect): boolean {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return false;
  return w * h >= 0.5 * Math.min(a.width * a.height, b.width * b.height);
}

/**
 * Fold the scan's per-sample boxes into fewer, longer ones: a secret that
 * stays on screen gives one box per sample, each overlapping the next in time
 * and place. Boxes that mostly overlap and whose windows touch become their
 * union (covering more, never less). Pure.
 */
export function mergeRedactions(regions: TimedRect[]): TimedRect[] {
  const out: TimedRect[] = [];
  for (const r of [...regions].sort((a, b) => a.start - b.start)) {
    const into = out.find((o) => r.start <= o.end && mostlyOverlap(o, r));
    if (!into) {
      out.push({ ...r });
      continue;
    }
    const x = Math.min(into.x, r.x);
    const y = Math.min(into.y, r.y);
    into.width = Math.max(into.x + into.width, r.x + r.width) - x;
    into.height = Math.max(into.y + into.height, r.y + r.height) - y;
    into.x = x;
    into.y = y;
    into.start = Math.min(into.start, r.start);
    into.end = Math.max(into.end, r.end);
  }
  return out;
}

export interface ErrorFinding {
  /** The OCR'd line, with secrets masked. */
  text: string;
  /** First and last sample it was seen on, in seconds from the clip start. */
  firstSeen: number;
  lastSeen: number;
}

/**
 * The distinct OCR'd lines that look like an error (errorPattern), in the
 * order they first appeared, each with when it was on screen. Secrets in them
 * are masked with secretPattern. The lines still showing on the last sample
 * come first, since that is usually the failure. Pure.
 */
export function errorFindings(
  frames: Array<{ t: number; lines: OcrLine[] }>,
  errorPattern: string,
  secretPattern: string | null,
): ErrorFinding[] {
  const found = new Map<string, ErrorFinding>();
  for (const frame of frames) {
    const hitLines = new Set(findMatches(frame.lines, errorPattern, true).map((m) => m.line));
    for (const line of hitLines) {
      const key = normalizeForMatch(line);
      const seen = found.get(key);
      if (seen) seen.lastSeen = frame.t;
      else found.set(key, { text: line, firstSeen: frame.t, lastSeen: frame.t });
    }
  }
  const lastT = frames.at(-1)?.t;
  const list = [...found.values()].sort(
    (a, b) => Number(b.lastSeen === lastT) - Number(a.lastSeen === lastT) || a.firstSeen - b.firstSeen,
  ).slice(0, MAX_ERROR_LINES);
  if (!secretPattern) return list;
  const masked = maskSecrets(list.map((f) => f.text), secretPattern);
  return list.map((f, i) => ({ ...f, text: masked[i] ?? f.text }));
}

export interface BugReportData {
  title: string;
  expected?: string;
  actual?: string;
  createdAt: string;
  clip: { start: number; end: number; recordingDurationSec: number; width: number; height: number };
  /** Names of the files in the report folder. */
  files: { clip: string; gif?: string; contactSheet?: string };
  gif?: { format: "gif" | "webp"; sizeBytes: number; withinBudget: boolean };
  steps: ReproStep[];
  /** Steps not written (past MAX_STEPS). */
  stepsOmitted?: number;
  /** Why there are no steps, when there are none. */
  stepsNote?: string;
  errors: ErrorFinding[];
  /** Resource usage summary lines (#335), when the recording had perf. */
  perf?: string[];
  /** App log lines around the clip (#334), times from the clip start. */
  logs?: Array<{ t: number; source: string; line: string; level?: string }>;
  /** read: OCR ran; unavailable: no Windows OCR here. */
  ocr: "read" | "unavailable";
  redaction: {
    scanned: boolean;
    everySec?: number;
    framesScanned?: number;
    /** Boxes from the secret scan, after merging. */
    found: number;
    /** Boxes the caller passed. */
    manual: number;
    /** The recording's sound in the clip: left out by default (#575). */
    audio?: "none" | "dropped" | "kept";
  };
  /** Ordered label -> value rows for the Environment table. */
  environment: Array<[string, string]>;
}

/** Inline code that survives any text: backticks become quotes. */
const code = (s: string) => `\`${s.replace(/`/g, "'").replace(/\s+/g, " ").trim()}\``;
/** A table cell: plain text, one line, no pipes (window titles are text
 * the recorded app chose). */
const cell = (s: string) => mdText(s);

/** report.md: ready for `gh issue create --body-file`. Pure. */
export function buildReportMarkdown(r: BugReportData): string {
  const out: string[] = [`# ${r.title.replace(/\s*\n\s*/g, " ")}`, ""];
  const span = `${formatTimecode(r.clip.start)}-${formatTimecode(r.clip.end)}`;
  out.push(
    `Recorded repro: ${r.clip.width}x${r.clip.height}, clip ${span} of a ${formatTimecode(r.clip.recordingDurationSec)} recording.`,
    "",
  );
  if (r.actual || r.expected) {
    if (r.actual) out.push("**Actual:** " + r.actual.trim(), "");
    if (r.expected) out.push("**Expected:** " + r.expected.trim(), "");
  }

  out.push("## Steps to reproduce", "");
  if (r.steps.length === 0) {
    out.push(`_${r.stepsNote ?? "No input events in the recording."} Add the steps by hand._`, "");
  } else {
    out.push("From the recording's input event log; times are on the recording's clock, positions in video pixels.", "");
    // Step text names controls and windows as the screen showed them: plain
    // text here, never links, images or headings.
    r.steps.forEach((s, i) => out.push(`${i + 1}. \`${formatTimecode(s.t)}\` ${mdText(s.text)}`));
    if (r.stepsOmitted) out.push("", `_${r.stepsOmitted} more steps not shown (see report.json)._`);
    out.push("");
  }

  out.push("## Error text on screen", "");
  if (r.ocr !== "read") {
    out.push("_Not read: Windows OCR is unavailable here._", "");
  } else if (r.errors.length === 0) {
    out.push("_None found by OCR in the clip._", "");
  } else {
    out.push("Read by OCR (best-effort, may contain misreads); times from the clip start.", "");
    for (const e of r.errors) {
      const when = e.firstSeen === e.lastSeen ? formatTimecode(e.firstSeen) : `${formatTimecode(e.firstSeen)}-${formatTimecode(e.lastSeen)}`;
      out.push(`- \`${when}\` ${code(e.text)}`);
    }
    out.push("");
  }

  if (r.perf && r.perf.length > 0) {
    out.push("## Resource usage", "", ...r.perf.map((l) => `- ${l}`), "");
  }

  if (r.logs) {
    out.push("## App logs", "");
    if (r.logs.length === 0) out.push("_No log lines during the clip._", "");
    else {
      out.push("Lines the app logged during the clip (and the 5 s before it); times from the clip start.", "", "```text");
      for (const l of r.logs) out.push(`${l.t < 0 ? "-" : ""}${formatTimecode(Math.abs(l.t))} [${fencedLine(l.source)}] ${fencedLine(l.line)}`);
      out.push("```", "");
    }
  }

  out.push("## Recording", "");
  if (r.files.gif) {
    out.push(
      "<!-- GitHub does not upload local files from --body-file: drag the GIF and clip into the issue, " +
        "or replace these links with the uploaded URLs. -->",
      `![Repro](${r.files.gif})`,
      "",
    );
  }
  out.push(`- Clip: [${r.files.clip}](${r.files.clip}) (${r3(r.clip.end - r.clip.start)} s)`);
  if (r.files.gif && r.gif) {
    const mb = (r.gif.sizeBytes / 1_000_000).toFixed(1);
    out.push(`- ${r.gif.format === "gif" ? "GIF" : "WebP"}: [${r.files.gif}](${r.files.gif}) (${mb} MB${r.gif.withinBudget ? "" : ", over the size budget"})`);
  }
  if (r.files.contactSheet) out.push(`- Contact sheet: [${r.files.contactSheet}](${r.files.contactSheet})`);
  out.push("");

  out.push("## Environment", "", "| | |", "|---|---|");
  for (const [k, v] of r.environment) out.push(`| ${cell(k)} | ${cell(v)} |`);
  out.push("");

  const red = r.redaction;
  const boxes = red.found + red.manual;
  out.push(
    "<sub>",
    red.scanned
      ? `Secret scan: OCR every ${red.everySec} s over ${red.framesScanned} frames; ${boxes} region${boxes === 1 ? "" : "s"} boxed out of the media. ` +
          "OCR is best-effort: review the clip before posting."
      : `Not scanned for secrets${red.manual > 0 ? ` (${red.manual} region${red.manual === 1 ? "" : "s"} boxed out by hand)` : ""}: review the clip before posting.`,
    ...(red.audio === "kept" ? ["The clip keeps the recording's sound, which is not scanned or redacted."] : red.audio === "dropped" ? ["The recording's sound is left out of the clip."] : []),
    `Generated by screencast-mcp bug_report, ${r.createdAt}.`,
    "</sub>",
    "",
  );
  return out.join("\n");
}

/** Most log lines a report quotes. */
const MAX_REPORT_LOG_LINES = 40;

/**
 * The app log lines for a report (#334): those from 5 s before the clip to its
 * end, timed from the clip start, the last MAX_REPORT_LOG_LINES of them (the
 * failure is usually at the end), secret-masked when `pattern` is given. Pure.
 */
export function logExcerpt(
  lines: ReadonlyArray<{ t: number; source: string; line: string; level?: string }>,
  clip: { start: number; end: number },
  pattern: string | null,
): Array<{ t: number; source: string; line: string; level?: string }> {
  const near = lines.filter((l) => l.t >= clip.start - 5 && l.t <= clip.end).slice(-MAX_REPORT_LOG_LINES);
  const masked = pattern ? maskSecrets(near.map((l) => l.line), pattern) : near.map((l) => l.line);
  return near.map((l, i) => ({ ...l, t: Math.round((l.t - clip.start) * 1000) / 1000, line: masked[i] ?? l.line }));
}

/**
 * Resource usage lines for a report (#335), from the samples inside the clip:
 * the peaks, memory growth, and stretches where CPU was pinned, timed from
 * the clip start. Empty when there are no samples there. Pure.
 */
export function perfLines(
  samples: readonly PerfSample[],
  clip: { start: number; end: number },
  proc?: { exe?: string },
): string[] {
  const inClip = samples.filter((s) => s.t >= clip.start && s.t <= clip.end).map((s) => ({ ...s, t: s.t - clip.start }));
  if (inClip.length === 0) return [];
  const sum = summarizePerf(inClip);
  const who = proc?.exe ?? "the app";
  return [
    ...(sum.peakCpu !== undefined ? [`${who} CPU peaked at ${sum.peakCpu}% of the machine`] : []),
    ...(sum.peakRssMB !== undefined ? [`${who} memory peaked at ${sum.peakRssMB} MB (${sum.rssGrowthMB! >= 0 ? "+" : ""}${sum.rssGrowthMB} MB over the clip)`] : []),
    `Machine CPU peaked at ${sum.peakSysCpu}%`,
    ...sum.busy.map((b) => `CPU pinned (>= 90%) from ${formatTimecode(b.start)} to ${formatTimecode(b.end)}`),
  ];
}
