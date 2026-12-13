/**
 * The input's event log, app log and perf sidecars, moved onto an edited
 * output's timeline (#352), so step_guide, read_events, zoom and bug_report
 * work on a trimmed or cut_idle'd result as they do on the raw recording.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { samePath } from "./paths.js";
import { readMarkers, retimeMarkers, writeMarkers, type TimeOp } from "./chapters.js";
import { errorMessage } from "./errors.js";
import { eventPaths, formatEventsJsonl, parseEventsJsonl, type InputEvent } from "./events.js";
import { logsPath } from "./logTail.js";
import { perfPath } from "./perf.js";
import { mapTime } from "./timeline.js";
import { sidecarPath } from "./sidecars.js";
import { r3 } from "./num.js";


/** Source pixels -> output pixels (x * sx + ox), as the pipeline tracks it
 * while only crops and scales have changed the frame. */
export interface Geometry {
  sx: number;
  sy: number;
  ox: number;
  oy: number;
}

/** Items with a `t` on the source's clock, moved through `ops`; those trimmed
 * away or past the output's end are dropped. Pure. */
export function retimeTimed<T extends { t: number }>(items: readonly T[], ops: readonly TimeOp[], durationSec: number | null): T[] {
  return items.flatMap((it) => {
    const t = mapTime(it.t, ops);
    return t === null || (durationSec !== null && t > durationSec) ? [] : [{ ...it, t: r3(t) }];
  });
}

/** Input events moved through `ops` and `geo` onto a `width` x `height`
 * output. A burst's or gap's length is mapped by its end. Pure. */
export function retimeEvents(
  events: readonly InputEvent[],
  ops: readonly TimeOp[],
  geo: Geometry,
  size: { width: number; height: number; durationSec: number | null },
): InputEvent[] {
  return events.flatMap((e) => {
    const t = mapTime(e.t, ops);
    if (t === null || (size.durationSec !== null && t > size.durationSec)) return [];
    const x = Math.round(e.x * geo.sx + geo.ox);
    const y = Math.round(e.y * geo.sy + geo.oy);
    const out: InputEvent = { ...e, t: r3(t), x, y, inFrame: e.inFrame && x >= 0 && y >= 0 && x < size.width && y < size.height };
    if (e.durationSec !== undefined) {
      const end = mapTime(e.t + e.durationSec, ops) ?? size.durationSec ?? t;
      out.durationSec = r3(Math.max(0, end - t));
    }
    return [out];
  });
}

function readJsonl<T>(path: string): T[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .flatMap((line) => {
      if (!line.trim()) return [];
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
}

const toJsonl = (items: readonly unknown[]) => items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : "");

/** Write the output's sidecars from the input's. `geo` null means a zoom,
 * reframe or backdrop moved the content, so logged positions no longer match:
 * the event log is left out and a note says why. Best effort per file. */
export function writeRetimedSidecars(
  input: string,
  output: string,
  plan: { timeOps: readonly TimeOp[]; geometry: Geometry | null; width: number; height: number; durationSec: number | null },
): { eventsPath?: string; logsPath?: string; perfPath?: string; note?: string } {
  const res: { eventsPath?: string; logsPath?: string; perfPath?: string; note?: string } = {};
  // Best effort per file, but a file that could not be written is said (#487).
  const notes: string[] = [];
  // The output's sidecars carry its full file name (demo.mkv.events.jsonl),
  // so next to a same-stem input (demo.mp4, whose own may still be the
  // earlier demo.events.jsonl) they are separate files (#394). The input's
  // are read wherever they are; a file that is the input's own is never
  // written.
  const evIn = eventPaths(input).jsonl;
  if (existsSync(evIn)) {
    const path = sidecarPath(output, "events.jsonl");
    if (!plan.geometry) {
      notes.push("The input's event log was not carried over: a zoom, reframe, backdrop, transform or stabilize moved the content, so logged positions no longer match.");
    } else if (!samePath(path, evIn)) {
      try {
        const events = retimeEvents(parseEventsJsonl(readFileSync(evIn, "utf8")), plan.timeOps, plan.geometry, plan);
        writeFileSync(path, formatEventsJsonl(events));
        res.eventsPath = path;
      } catch (err) {
        notes.push(`The event log was not carried over: ${errorMessage(err)}`);
      }
    }
  }
  for (const [key, kind, pathOf] of [
    ["logsPath", "logs.jsonl", logsPath],
    ["perfPath", "perf.jsonl", perfPath],
  ] as const) {
    const from = pathOf(input);
    if (!existsSync(from)) continue;
    const path = sidecarPath(output, kind);
    if (samePath(path, from)) continue;
    try {
      writeFileSync(path, toJsonl(retimeTimed(readJsonl<{ t: number }>(from), plan.timeOps, plan.durationSec)));
      res[key] = path;
    } catch (err) {
      notes.push(`The ${kind} sidecar was not carried over: ${errorMessage(err)}`);
    }
  }
  if (notes.length > 0) res.note = notes.join(" ");
  return res;
}

/** What a single-edit tool's output carries over from its input (#577): the
 * event log, app log and perf sidecars and the markers, moved through `ops`
 * onto the output's clock, as the same edit in a pipeline does. Best effort:
 * a file that cannot be written becomes a note. */
export function carrySidecars(
  input: string,
  output: string,
  ops: readonly TimeOp[],
  frame: { width: number | null; height: number | null; durationSec: number | null },
): { eventsPath?: string; logsPath?: string; perfPath?: string; markersPath?: string; note?: string } {
  const res: { eventsPath?: string; logsPath?: string; perfPath?: string; markersPath?: string; note?: string } = writeRetimedSidecars(input, output, {
    timeOps: ops,
    geometry: { sx: 1, sy: 1, ox: 0, oy: 0 },
    width: frame.width ?? 0,
    height: frame.height ?? 0,
    durationSec: frame.durationSec,
  });
  const markers = readMarkers(input);
  if (markers.length > 0) {
    try {
      const kept = retimeMarkers(markers, ops).filter((m) => m.t < (frame.durationSec ?? Infinity));
      if (kept.length > 0) res.markersPath = writeMarkers(output, kept, undefined, sidecarPath(output, "markers.json"));
    } catch (err) {
      res.note = [res.note, `The markers were not carried over: ${errorMessage(err)}`].filter(Boolean).join(" ");
    }
  }
  return res;
}
