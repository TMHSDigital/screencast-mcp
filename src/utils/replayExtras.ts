/**
 * App logs and perf samples for a replay buffer (#563). A replay session's
 * log tailer and perf sampler keep running in memory (the sampler trimmed to
 * the buffer's length); save_replay takes the clip's window from them,
 * re-timed to the clip, and writes them beside it as a stopped recording's
 * sidecars are.
 */
import { writeFileSync } from "node:fs";
import { convertLogLines, formatLogsJsonl, logsPath, type RawLogLine } from "./logTail.js";
import { convertPerfSamples, formatPerfJsonl, perfPath, type RawPerfSample } from "./perf.js";
import { r3 } from "./num.js";

interface Extras {
  startMs: number;
  logs?: () => readonly RawLogLine[];
  perf?: () => readonly RawPerfSample[];
}

const live = new Map<string, Extras>();

/** Register what a replay session collects (replaced field by field). */
export function registerReplayExtras(id: string, extras: Partial<Extras> & { startMs: number }): void {
  live.set(id, { ...live.get(id), ...extras });
}

export function forgetReplayExtras(id: string): void {
  live.delete(id);
}

/** Write the clip's logs and perf samples beside `output`, timed from the
 * clip's start; the paths written, or nothing when the session has none. */
export function saveReplayExtras(id: string, output: string, fromSec: number, toSec: number, nowMs: number = Date.now()): { logsPath?: string; perfPath?: string } {
  const x = live.get(id);
  if (!x) return {};
  const clock = { startMs: x.startMs, endSec: r3((nowMs - x.startMs) / 1000) };
  const inClip = <T extends { t: number }>(items: T[]) => items.filter((i) => i.t >= fromSec && i.t <= toSec).map((i) => ({ ...i, t: r3(i.t - fromSec) }));
  const out: { logsPath?: string; perfPath?: string } = {};
  if (x.logs) {
    const path = logsPath(output);
    writeFileSync(path, formatLogsJsonl(inClip(convertLogLines(x.logs(), clock))));
    out.logsPath = path;
  }
  if (x.perf) {
    const path = perfPath(output);
    writeFileSync(path, formatPerfJsonl(inClip(convertPerfSamples(x.perf(), clock))));
    out.perfPath = path;
  }
  return out;
}
