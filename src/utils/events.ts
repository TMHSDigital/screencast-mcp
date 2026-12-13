/**
 * Input event log for recordings (#118): mouse clicks, scroll, and sampled
 * cursor positions, plus key presses, on the video's clock and in video pixels.
 *
 * A small helper (C# low-level mouse/keyboard hooks, compiled by PowerShell)
 * runs for the life of one recording and appends raw lines to
 * `<recording>.events.raw`:
 *
 *   <epoch ms>,<type>,<x>,<y>,<data>
 *
 * When ffmpeg exits the raw file is converted to `<recording>.events.jsonl`:
 * times become seconds from the first video frame (gdigrab reports that frame's
 * wall-clock time as `start:`), and coordinates are shifted by the capture
 * origin so they are video pixels.
 *
 * Keys are never logged as text, and typed keys are not logged one by one
 * (#210): typing becomes `typing` bursts (start and length on a 0.5 s grid),
 * because per-key timing alone leaks password lengths and can partly
 * reconstruct text. "shortcuts" also names chords made with Ctrl, Alt, or Win
 * (Ctrl+S, Alt+Tab) as timed `key` events, which is what a keystroke overlay
 * shows; plain typing, Shift+letter, and AltGr characters (including
 * Ctrl+Alt+key on AltGr layouts) stay bursts. There is no mode that records
 * typed text: that would be a system-wide keylogger.
 *
 * The helper also writes a heartbeat every second and notes when Windows saw
 * input its hooks did not. Those become `gap` events, so a log that stopped
 * early says so instead of looking complete.
 *
 * With `focus` (#323) it also notes foreground-window changes, checked every
 * 250 ms, as `focus` events naming the app's exe; window titles (which can
 * name documents, chats, or sites) only with focus "title".
 *
 * Everything but `startEventLogger` is pure so it is unit-tested anywhere.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { ScreencastError } from "./errors.js";
import { addTypeCached, powerShellArgs, shimCacheDir, withPayloadFile } from "./powershell.js";
import { videoTimeSec, type ClockSpan } from "./clock.js";
import { existingSidecarGroup } from "./sidecars.js";
import { r3 } from "./num.js";
import { assetPath } from "./packageRoot.js";
import { systemProgram } from "./programs.js";

export type KeyMode = "masked" | "shortcuts";
export const DEFAULT_KEY_MODE: KeyMode = "masked";
export const EVENT_TYPES = ["down", "up", "move", "wheel", "key", "typing", "gap", "focus"] as const;
export type EventType = (typeof EVENT_TYPES)[number];
/** What focus events log (#323): nothing, the foreground app's exe, or the
 * exe and its window title. */
type FocusMode = "off" | "app" | "title";

/** Cursor positions are sampled at most this often while the mouse moves. */
export const MOVE_SAMPLE_MS = 33;

export interface InputEvent {
  /** Seconds from the first video frame. */
  t: number;
  type: EventType;
  /** Cursor position in video pixels (may fall outside the frame). */
  x: number;
  y: number;
  /** False when the cursor was outside the recorded area. */
  inFrame: boolean;
  /** down / up: left | right | middle | x1 | x2. */
  button?: string;
  /** wheel: notches, positive = away from the user / right. */
  delta?: number;
  /** wheel: vertical or horizontal. */
  axis?: "vertical" | "horizontal";
  /** key: the chord, in shortcuts mode (e.g. "Ctrl+S"). */
  keys?: string;
  /** typing: how long the burst lasted; gap: how long input may be missing. */
  durationSec?: number;
  /** gap: why events may be missing. */
  reason?: GapReason;
  /** focus: the foreground app's executable (e.g. "notepad.exe"). */
  app?: string;
  /** focus: its window title, only with focus "title". */
  title?: string;
  /** down, with elements: the UI Automation element under the press (#333). */
  element?: UiElement;
}

/** A UI element as UI Automation describes it. */
export interface UiElement {
  /** Control type, e.g. "Button", "MenuItem", "Edit". */
  role: string;
  /** Accessible name ("Save"); never logged for password fields. */
  name?: string;
  /** The owning app's executable. */
  app?: string;
  automationId?: string;
}

/** input_not_seen: Windows saw input the hooks did not (hook removed, or input
 * to an elevated window or the secure desktop). helper_stalled / helper_stopped:
 * the helper's heartbeat paused or ended before the recording did. */
export type GapReason = "input_not_seen" | "helper_stalled" | "helper_stopped";

export interface CaptureFrame {
  /** Desktop position of the video's top-left pixel. */
  x: number;
  y: number;
  /** Video size in pixels. */
  w: number;
  h: number;
}

/**
 * Convert raw helper lines to events. Lines that do not parse are skipped (the
 * last one can be cut short when the helper is killed). Events before the first
 * frame or after `endSec` are dropped.
 */
export function convertEvents(
  raw: string,
  opts: { startMs: number; frame: CaptureFrame; endSec?: number; spans?: ClockSpan[] },
): InputEvent[] {
  const spans = opts.spans && opts.spans.length > 0 ? opts.spans : null;
  const out: InputEvent[] = [];
  const beats: number[] = [];
  // The window in front when the video starts: the last focus change before
  // the first frame, shown at t = 0.
  let startFocus: InputEvent | null = null;
  // The window brought to the front while paused, shown at the resume (#551),
  // keyed by the resume's video time; the last change in a pause wins.
  const resumeFocus = new Map<number, InputEvent>();
  const elements = elementLines(raw);
  let missFrom: { t: number; x: number; y: number } | null = null;
  const gap = (t: number, x: number, y: number, untilSec: number, reason: GapReason) => {
    const from = Math.max(0, t);
    const until = opts.endSec !== undefined ? Math.min(untilSec, opts.endSec) : untilSec;
    if (until > from) out.push({ t: r3(from), type: "gap", x, y, inFrame: false, durationSec: r3(until - from), reason });
  };
  for (const line of raw.split(/\r?\n/)) {
    const parts = line.split(",");
    if (parts.length < 4) continue;
    const [ms, type, xs, ys] = parts;
    // A window title can hold commas: data is everything after the fourth.
    const data = parts.slice(4).join(",");
    const epoch = Number(ms);
    const dx = Number(xs);
    const dy = Number(ys);
    if (!Number.isFinite(epoch) || !Number.isFinite(dx) || !Number.isFinite(dy)) continue;
    // Across pauses (#200), input during a paused stretch is not in the video.
    let vt = spans ? videoTimeSec(epoch, spans) : (epoch - opts.startMs) / 1000;
    // A typing burst is stamped at its start rounded down to a 0.5 s grid, so
    // one typed just after the first frame or a resume can be stamped before
    // it: keep the part inside the video, from its start (#611).
    let typedMs: number | null = null;
    if (type === "typing" && (vt === null || vt < 0)) {
      const endEpoch = epoch + (Number(data) || 0);
      const endVt = spans ? videoTimeSec(endEpoch, spans) : (endEpoch - opts.startMs) / 1000;
      const from = vt === null ? (spans?.find((s) => s.startMs > epoch)?.offsetSec ?? null) : 0;
      if (endVt !== null && from !== null && endVt > from) {
        vt = from;
        typedMs = Math.round((endVt - from) * 1000);
      }
    }
    if (vt === null) {
      const resume = spans ? spans.find((s) => s.startMs > epoch) : undefined;
      if (resume && type === "focus") resumeFocus.set(r3(resume.offsetSec), { t: r3(resume.offsetSec), type: "focus", x: 0, y: 0, inFrame: false, ...focusData(data) });
      // Input seen again while paused: the gap ends where that stretch of video
      // did, not at the end of the recording (#612).
      if (resume && type === "resume" && missFrom) {
        gap(missFrom.t, missFrom.x, missFrom.y, resume.offsetSec, "input_not_seen");
        missFrom = null;
      }
      continue;
    }
    const t = Math.round(vt * 1000) / 1000;
    if (type === "hb") {
      beats.push(t);
      continue;
    }
    if (type === "miss") {
      missFrom ??= { t, x: dx - opts.frame.x, y: dy - opts.frame.y };
      continue;
    }
    if (type === "resume") {
      if (missFrom) gap(missFrom.t, missFrom.x, missFrom.y, t, "input_not_seen");
      missFrom = null;
      continue;
    }
    if (type === undefined || type === "gap" || !(EVENT_TYPES as readonly string[]).includes(type)) continue;
    if (type === "focus" && t < 0) {
      startFocus = { t: 0, type: "focus", x: 0, y: 0, inFrame: false, ...focusData(data) };
      continue;
    }
    if (t < 0 || (opts.endSec !== undefined && t > opts.endSec)) continue;
    const x = dx - opts.frame.x;
    const y = dy - opts.frame.y;
    const ev: InputEvent = {
      t,
      type: type as EventType,
      x,
      y,
      inFrame: x >= 0 && y >= 0 && x < opts.frame.w && y < opts.frame.h,
    };
    if (type === "down" || type === "up") ev.button = data || "left";
    if (type === "down") {
      const el = elements.get(`${ms},${xs},${ys}`);
      if (el) ev.element = el;
    }
    if (type === "wheel") {
      const [axis, notches] = data.split(":");
      ev.axis = axis === "h" ? "horizontal" : "vertical";
      ev.delta = Number(notches) || 0;
    }
    if (type === "key" && data) ev.keys = data;
    if (type === "typing") ev.durationSec = r3((typedMs ?? (Number(data) || 0)) / 1000);
    if (type === "focus") Object.assign(ev, focusData(data), { inFrame: false });
    out.push(ev);
  }
  if (startFocus && !out.some((e) => e.type === "focus" && e.t === 0)) out.push(startFocus);
  for (const [t, ev] of resumeFocus) {
    if ((opts.endSec === undefined || t <= opts.endSec) && !out.some((e) => e.type === "focus" && e.t === t)) out.push(ev);
  }
  // A loop, not a spread: a long session's log exceeds the argument limit (#488).
  const lastSec = opts.endSec ?? [...out.map((e) => e.t), ...beats].reduce((m, t) => (t > m ? t : m), 0);
  if (missFrom) gap(missFrom.t, missFrom.x, missFrom.y, lastSec, "input_not_seen");
  // Heartbeats only exist in logs from helpers that write them.
  beats.sort((a, b) => a - b);
  const last = beats.at(-1);
  if (last !== undefined) {
    beats.reduce((prev, beat) => {
      if (beat - prev > HEARTBEAT_GAP_SEC) gap(prev, 0, 0, beat, "helper_stalled");
      return beat;
    });
    if (opts.endSec !== undefined && opts.endSec - last > HEARTBEAT_GAP_SEC) gap(last, 0, 0, opts.endSec, "helper_stopped");
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The helper's `elem` lines, keyed by the time and position of the press
 * they describe (written with the same values as its `down` line). Data is
 * `<role>|<exe>|<automationId>|<name>`; the name can hold anything. Pure. */
function elementLines(raw: string): Map<string, UiElement> {
  const out = new Map<string, UiElement>();
  // Most logs have no element lines: skip the second split of the whole log (#594).
  if (!raw.includes(",elem,")) return out;
  for (const line of raw.split(/\r?\n/)) {
    const parts = line.split(",");
    if (parts[1] !== "elem" || parts.length < 5) continue;
    const [role = "", app = "", automationId = "", ...rest] = parts.slice(4).join(",").split("|");
    const name = rest.join("|").trim();
    if (!role && !name) continue;
    out.set(`${parts[0]},${parts[2]},${parts[3]}`, {
      role: role || "Element",
      ...(name ? { name } : {}),
      ...(app ? { app } : {}),
      ...(automationId ? { automationId } : {}),
    });
  }
  return out;
}

/** A focus line's data, `<exe>` or `<exe>|<title>`. Pure. */
function focusData(data: string): { app: string; title?: string } {
  const bar = data.indexOf("|");
  if (bar < 0) return { app: data || "unknown" };
  const title = data.slice(bar + 1).trim();
  return { app: data.slice(0, bar) || "unknown", ...(title ? { title } : {}) };
}

/** The gaps in a log, for a summary: where events may be missing. */
export function eventGaps(events: readonly InputEvent[]): Array<{ t: number; durationSec: number; reason: GapReason }> {
  return events
    .filter((e) => e.type === "gap")
    .map((e) => ({ t: e.t, durationSec: e.durationSec ?? 0, reason: e.reason ?? "input_not_seen" }));
}

export function formatEventsJsonl(events: InputEvent[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : "");
}

/** Parsed event logs by path, kept while the file is unchanged (#594): paging
 * through a long log with read_events parsed all of it on every call. */
const logCache = new Map<string, { mtimeMs: number; size: number; events: readonly InputEvent[] }>();
const LOG_CACHE_MAX = 4;

/** parseEventsJsonl of a finished log file, cached by its size and mtime.
 * The array is shared: callers must not change it. */
export function readEventLog(path: string): readonly InputEvent[] {
  const st = statSync(path);
  const hit = logCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.events;
  const events = parseEventsJsonl(readFileSync(path, "utf8"));
  logCache.delete(path);
  logCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, events });
  while (logCache.size > LOG_CACHE_MAX) logCache.delete(logCache.keys().next().value!);
  return events;
}

export function parseEventsJsonl(text: string): InputEvent[] {
  const out: InputEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = normalizeEvent(JSON.parse(line));
      if (e) out.push(e);
    } catch {
      // A torn line: skip it rather than fail the whole read.
    }
  }
  return out;
}

/** Pointer events need a position; the others may leave it out. */
const POSITIONED = new Set<EventType>(["down", "up", "move", "wheel"]);

/**
 * One event as read from a log, which may be written by a caller's own
 * driver rather than the logger (#437): `t` and a known `type` are required,
 * as are `x` and `y` for pointer events; `inFrame` defaults to true and a
 * key event's position to 0,0. Anything else is null and skipped. Pure.
 */
export function normalizeEvent(raw: unknown): InputEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Partial<InputEvent>;
  if (typeof e.t !== "number" || !Number.isFinite(e.t)) return null;
  if (typeof e.type !== "string" || !(EVENT_TYPES as readonly string[]).includes(e.type)) return null;
  const positioned = POSITIONED.has(e.type);
  const hasXY = typeof e.x === "number" && Number.isFinite(e.x) && typeof e.y === "number" && Number.isFinite(e.y);
  if (positioned && !hasXY) return null;
  // Built from the known fields only: anything else on the line is not part
  // of an event and is not passed on. An optional field of the wrong shape is
  // dropped too (#502): a durationSec of "2" would surface as NaN in a summary.
  const out: InputEvent = {
    t: e.t,
    type: e.type,
    x: hasXY ? e.x! : 0,
    y: hasXY ? e.y! : 0,
    inFrame: typeof e.inFrame === "boolean" ? e.inFrame : true,
  };
  const src = e as Record<string, unknown>;
  const fields = out as unknown as Record<string, unknown>;
  for (const key of ["button", "keys", "reason", "app", "title"]) {
    if (typeof src[key] === "string") fields[key] = src[key];
  }
  for (const key of ["delta", "durationSec"]) {
    if (typeof src[key] === "number" && Number.isFinite(src[key])) fields[key] = src[key];
  }
  if (e.axis === "vertical" || e.axis === "horizontal") out.axis = e.axis;
  const el = src.element as Record<string, unknown> | undefined;
  if (el && typeof el === "object" && typeof el.role === "string") {
    out.element = { role: el.role };
    for (const key of ["name", "app", "automationId"] as const) {
      if (typeof el[key] === "string") out.element[key] = el[key] as string;
    }
  }
  return out;
}

interface EventQuery {
  from?: number;
  to?: number;
  types?: EventType[];
  /** Only events whose cursor was inside the recorded area. */
  inFrameOnly?: boolean;
}

export function selectEvents(events: readonly InputEvent[], q: EventQuery): InputEvent[] {
  return events.filter(
    (e) =>
      (q.from === undefined || e.t >= q.from) &&
      (q.to === undefined || e.t <= q.to) &&
      (!q.types || q.types.includes(e.type)) &&
      (!q.inFrameOnly || e.inFrame),
  );
}

/** Counts per type, for a one-line summary. */
export function summarizeEvents(events: readonly InputEvent[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of events) {
    const key =
      e.type === "down" ? "clicks"
      : e.type === "move" ? "moves"
      : e.type === "key" ? "shortcuts"
      : e.type === "typing" ? "typingBursts"
      : e.type === "wheel" ? "scrolls"
      : e.type === "gap" ? "gaps"
      : e.type === "focus" ? "appSwitches"
      : null;
    if (key) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Typing is logged as bursts on this grid (ms), never as single keys (#210). */
const TYPING_GRAIN_MS = 500;
/** A pause this long (ms) ends a typing burst. */
const TYPING_GAP_MS = 1000;
/** The helper reports missed input when Windows saw input this long (ms)
 * after the hooks last ran: the hook was removed, or the input went to an
 * elevated window or the secure desktop. */
const MISSED_INPUT_MS = 2000;
/** Helper heartbeats arrive every second; a gap longer than this (s) means
 * the helper stalled or stopped. */
const HEARTBEAT_GAP_SEC = 3;

// The hook helper. __PATH__ is the raw output file (base64 UTF-8), __MODE__ is
// 1 for shortcuts, __PARENT__ the server pid: the helper exits on its own if
// the server dies, so a crash cannot leave a hook running.
// The C# is compiled once and cached (addTypeCached, #472); the script is too
// long for -EncodedCommand then, so it runs from a payload file.
/** The input hook's C# (assets/hooks/ScEvents.cs), with its timing
 * constants filled in. A real file (#501), so it can be read, formatted and
 * compiled on its own; the source is the same text the DLL cache is keyed on. */
function scEventsSource(): string {
  return hookSource("ScEvents.cs", { TYPING_GRAIN_MS, TYPING_GAP_MS, MISSED_INPUT_MS, MOVE_SAMPLE_MS });
}

const PS_HOOK = `
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
__SCEVENTS__
[ScEvents]::Rot=__ROTATE__
[ScEvents]::Focus=__FOCUS__
[ScEvents]::Hotkeys=$__HOTKEYS__
__ELEMS__
[ScEvents]::Run([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PATH__')), [bool]__MODE__, __PARENT__)
`;

// Elements (#333), compiled only when asked for: loading UI Automation adds
// about 0.4 s to every helper start. ScElems.At describes the element at a
// desktop point as `<role>|<exe>|<automationId>|<name>`, with no name for a
// password field; ScEvents calls it from its own thread, never in the hook.
function scElemsSource(): string {
  return hookSource("ScElems.cs");
}

/** A C# helper from assets/hooks, its __NAME__ placeholders replaced (#501).
 * Line endings are normalized, so a CRLF checkout compiles to the same text
 * (and the same cached DLL) as an LF one. */
export function hookSource(file: string, values: Record<string, number> = {}): string {
  let text = readFileSync(assetPath("hooks", file), "utf8").replace(/\r\n/g, "\n");
  for (const [name, value] of Object.entries(values)) text = text.replaceAll(`__${name}__`, String(value));
  return text;
}

const PS_ELEMENTS = `
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$refs=@([System.Windows.Automation.AutomationElement].Assembly.Location,[System.Windows.Automation.ControlType].Assembly.Location,[System.Windows.Point].Assembly.Location)
__SCELEMS__
[ScEvents]::Describer=[Delegate]::CreateDelegate([Func[double,double,string]],[ScElems].GetMethod('At'))
`;

/** Optional parts of the event log. */
interface HookOptions {
  /** > 0 rotates the log (see rotatedLogPath); 0 never does. */
  rotateSec?: number;
  /** Foreground-window changes (#323). */
  focus?: FocusMode;
  /** The UI Automation element under each press (#333). */
  elements?: boolean;
  /** Register the recording hotkeys (#337). */
  hotkeys?: boolean;
}

export type HotkeyAction = "marker" | "stop";

/** The recording hotkeys (#337), as a person presses them. */
export const HOTKEYS: Record<HotkeyAction, string> = { marker: "Ctrl+Alt+Shift+M", stop: "Ctrl+Alt+Shift+S" };

/** What a helper stdout line says about hotkeys, or null. Pure. */
export function parseHotkeyLine(line: string): { pressed: HotkeyAction } | { taken: HotkeyAction } | null {
  const m = /^(hotkey|hotkey-taken) (marker|stop)\s*$/.exec(line);
  if (!m) return null;
  const action = m[2] as HotkeyAction;
  return m[1] === "hotkey" ? { pressed: action } : { taken: action };
}

export function buildHookScript(rawPath: string, mode: KeyMode, parentPid: number, opts: HookOptions = {}, cacheDir = shimCacheDir()): string {
  const rotateMs = Math.max(0, Math.round((opts.rotateSec ?? 0) * 1000));
  const focus = opts.focus ?? "off";
  return PS_HOOK.replace("__PATH__", Buffer.from(rawPath, "utf8").toString("base64"))
    .replace("__MODE__", mode === "shortcuts" ? "1" : "0")
    .replace("__PARENT__", String(parentPid))
    .replace("__ROTATE__", String(rotateMs))
    .replace("__FOCUS__", focus === "title" ? "2" : focus === "app" ? "1" : "0")
    .replace("__HOTKEYS__", opts.hotkeys ? "true" : "false")
    // Last, and through functions: the inserted code is not searched for
    // placeholders, and "$" in it is not a replacement pattern.
    .replace("__ELEMS__", () => (opts.elements ? PS_ELEMENTS : ""))
    .replace("__SCEVENTS__", () => addTypeCached(scEventsSource(), "ScEvents", cacheDir))
    .replace("__SCELEMS__", () => addTypeCached(scElemsSource(), "ScElems", cacheDir, { referencedAssemblies: "$refs" }));
}

/** Where a rotating log's previous period goes (#258): the helper renames the
 * live file to this every `rotateSec`, replacing the one before. Pure. */
export function rotatedLogPath(rawPath: string): string {
  return `${rawPath}.1`;
}

/** Keep only raw lines stamped at or after `sinceMs` (epoch). Pure. */
export function rawLinesSince(raw: string, sinceMs: number): string {
  const lines = raw.split(/\r?\n/);
  const at = (line: string) => {
    const comma = line.indexOf(",");
    return comma > 0 ? Number(line.slice(0, comma)) : NaN;
  };
  // The last focus change before sinceMs says which window is in front at
  // it (focus lines are written only on a change), so it is kept (#551).
  const before = lines.filter((l) => at(l) < sinceMs && l.split(",")[1] === "focus").at(-1);
  const kept = lines.filter((l) => {
    const ms = at(l);
    return Number.isFinite(ms) && ms >= sinceMs;
  });
  return (before ? [before, ...kept] : kept).join("\n");
}

/**
 * Read a (possibly rotating) raw event log: the previous period, then the
 * live file, keeping lines from `sinceMs` on. With rotation both files are
 * bounded, so the cost does not grow with the session's length (#258). A file
 * missing or swapped mid-read counts as empty.
 */
export function readRawEventLog(rawPath: string, sinceMs = -Infinity): string {
  const read = (p: string) => {
    try {
      return existsSync(p) ? readFileSync(p, "utf8") : "";
    } catch {
      return "";
    }
  };
  const text = `${read(rotatedLogPath(rawPath))}\n${read(rawPath)}`;
  return sinceMs === -Infinity ? text : rawLinesSince(text, sinceMs);
}

/** PowerShell reports errors on a redirected stderr as CLIXML; keep the text. */
export function cleanPsError(stderr: string): string {
  if (!stderr.startsWith("#< CLIXML")) return stderr.trim();
  const parts = [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1]);
  return parts
    .join("")
    .replace(/_x000D__x000A_/g, "\n")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
    .trim();
}

/** Runs the hook script from the payload file. Dot-sourced from a script
 * block, so the execution policy, which applies to -File, does not. */
const HOOK_LOADER = ". ([scriptblock]::Create($Payload))";

/** How long the helper gets to compile its hooks and report ready. */
export const LOGGER_READY_TIMEOUT_MS = 20_000;

/** Start the hook helper and resolve once its hooks are installed. With
 * `rotateSec`, the log rotates (replay buffers, #258); `focus` logs
 * foreground-window changes (#323); `elements` the UI element under each press (#333). */
export async function startEventLogger(
  rawPath: string,
  mode: KeyMode,
  opts: HookOptions & { onHotkey?: (action: HotkeyAction) => void } = {},
): Promise<ChildProcess> {
  if (process.platform !== "win32") {
    throw new ScreencastError("The input event log is implemented for Windows only.");
  }
  rmSync(`${rawPath}.stop`, { force: true }); // a stale one would stop the helper at once
  // The script is read from a payload file at start; it is deleted once the
  // helper is ready or has failed.
  return withPayloadFile(buildHookScript(rawPath, mode, process.pid, opts), (payload) => runEventHelper(rawPath, opts, payload));
}

async function runEventHelper(rawPath: string, opts: { onHotkey?: (action: HotkeyAction) => void }, payload: string): Promise<ChildProcess> {
  const child = spawn(systemProgram("powershell"), powerShellArgs(HOOK_LOADER, payload), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  // Hotkey lines (#337): a press calls onHotkey; a chord another app holds is
  // remembered for hotkeysTaken.
  const taken: HotkeyAction[] = [];
  takenHotkeys.set(child, taken);
  let pending = "";
  child.stdout?.on("data", (d) => {
    pending += d.toString();
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const h = parseHotkeyLine(line);
      if (!h) continue;
      if ("taken" in h) taken.push(h.taken);
      else {
        try {
          opts.onHotkey?.(h.pressed);
        } catch {
          /* a hotkey handler must never take the logger down */
        }
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (why: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(new ScreencastError(`Could not start the input event log: ${why}`));
    };
    const timer = setTimeout(() => fail(`no response in ${LOGGER_READY_TIMEOUT_MS / 1000}s`), LOGGER_READY_TIMEOUT_MS);
    child.stdout?.on("data", (d) => {
      if (!settled && d.toString().includes("ready")) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("error", (err) => fail(err.message));
    child.on("exit", (code) => fail(cleanPsError(stderr) || `helper exited with code ${code}`));
  });
  stopFiles.set(child, `${rawPath}.stop`);
  return child;
}

const takenHotkeys = new WeakMap<ChildProcess, HotkeyAction[]>();

/** Hotkeys the helper could not register because another app holds them. */
export function hotkeysTaken(child: ChildProcess): HotkeyAction[] {
  return [...(takenHotkeys.get(child) ?? [])];
}

/** Stop file per helper: when it appears, the helper writes out its buffer
 * and any open typing burst, then exits. */
const stopFiles = new WeakMap<ChildProcess, string>();

/** How long a helper gets to flush and exit before it is killed. */
export const LOGGER_STOP_GRACE_MS = 2_000;

/** Stop the helper and wait for it to exit, so the raw file is complete. */
export function stopEventLogger(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  let stop = stopFiles.get(child);
  if (stop) {
    try {
      writeFileSync(stop, "");
    } catch {
      stop = undefined; // fall back to killing it
    }
  }
  return new Promise<void>((resolve) => {
    const kill = setTimeout(() => child.kill(), stop ? LOGGER_STOP_GRACE_MS : 0);
    const done = setTimeout(resolve, LOGGER_STOP_GRACE_MS + 5_000);
    child.once("exit", () => {
      clearTimeout(kill);
      clearTimeout(done);
      resolve();
    });
  }).finally(() => {
    if (stop) rmSync(stop, { force: true });
  });
}

/** Sibling paths for a recording's raw and converted event logs:
 * `rec.mp4.events.raw` and `rec.mp4.events.jsonl`. When neither is there but
 * a log under the earlier stem-keyed name is (`rec.events.jsonl`, #394), that
 * pair, so older recordings and caller-written logs are still found. */
export function eventPaths(recording: string): { raw: string; jsonl: string } {
  const g = existingSidecarGroup(recording, ["events.raw", "events.jsonl"] as const);
  return { raw: g["events.raw"], jsonl: g["events.jsonl"] };
}

/** Apply the output's existing-file protection to its event log siblings
 * (#185): without `overwrite`, an existing .events.jsonl or .events.raw is an
 * error rather than replaced (or appended to). With it, a leftover raw log is
 * cleared so the helper's appends do not mix two recordings. */
export function prepareEventPaths(paths: { raw: string; jsonl: string }, overwrite = false): void {
  if (!overwrite) {
    const existing = [paths.jsonl, paths.raw].find((p) => existsSync(p));
    if (existing) {
      throw new ScreencastError(
        `Event log already exists: ${existing}. Pass overwrite: true to replace it, or choose a different output path.`,
      );
    }
    return;
  }
  rmSync(paths.raw, { force: true });
}

/** Convert the raw helper output to the recording's events.jsonl and remove
 * the raw file. Returns how many events were kept. */
export function writeEventsFile(
  paths: { raw: string; jsonl: string },
  opts: { startMs: number; frame: CaptureFrame; endSec?: number; spans?: ClockSpan[] },
): InputEvent[] {
  const raw = existsSync(paths.raw) ? readFileSync(paths.raw, "utf8") : "";
  const events = convertEvents(raw, opts);
  writeFileSync(paths.jsonl, formatEventsJsonl(events));
  try {
    unlinkSync(paths.raw);
  } catch {
    // Left behind if locked; harmless and gitignored.
  }
  return events;
}
