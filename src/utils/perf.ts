/**
 * A performance track beside the video (#335). While a recording runs, the
 * machine's CPU and memory are sampled every second in Node, and, for a
 * window target, the owning process's CPU time and working set by one
 * long-lived PowerShell loop (which exits on its own if the server dies).
 * When the recording ends the samples move onto the video clock (pauses cut
 * out) into `<recording>.perf.jsonl`, with a summary of the peaks that
 * bug_report quotes ("CPU pinned at 98% from 0:12 to 0:31").
 *
 * Everything but PerfSampler is pure.
 */
import { type ChildProcess } from "node:child_process";
import { cpus, freemem, totalmem } from "node:os";
import { videoTimeSec, type ClockSpan } from "./clock.js";
import { existingSidecarPath } from "./sidecars.js";
import { spawnPowerShellHelper } from "./powershell.js";

const PERF_INTERVAL_MS = 1000;
/** A stretch at or above this CPU share counts as pinned. */
export const BUSY_CPU_PCT = 90;

export interface RawPerfSample {
  epochMs: number;
  /** Machine CPU busy, 0-100. */
  sysCpu: number;
  /** Machine memory in use, 0-100. */
  sysMem: number;
  /** The target process: CPU as a share of the whole machine (0-100), and its working set. */
  cpu?: number;
  rssMB?: number;
}

export interface PerfSample extends Omit<RawPerfSample, "epochMs"> {
  /** Seconds on the video's clock. */
  t: number;
}

export interface PerfSummary {
  samples: number;
  peakSysCpu: number;
  peakCpu?: number;
  peakRssMB?: number;
  /** Working set at the end minus at the start. */
  rssGrowthMB?: number;
  /** Stretches where the process (or, without one, the machine) was at or
   * above BUSY_CPU_PCT, at least 2 s long. */
  busy: Array<{ start: number; end: number }>;
  process?: { pid: number; exe?: string };
}

/** Machine CPU busy share between two os.cpus() readings. Pure. */
export function cpuBusyPct(a: ReturnType<typeof cpus>, b: ReturnType<typeof cpus>): number {
  let busy = 0;
  let total = 0;
  b.forEach((c, i) => {
    const p = a[i];
    if (!p) return;
    const d = (k: keyof typeof c.times) => c.times[k] - p.times[k];
    const all = d("user") + d("nice") + d("sys") + d("idle") + d("irq");
    busy += all - d("idle");
    total += all;
  });
  return total > 0 ? Math.round((busy / total) * 1000) / 10 : 0;
}

/** One process line from the PowerShell loop: `<epoch ms>,<cpu ms>,<working set bytes>`. Pure. */
export function parseProcLine(line: string): { epochMs: number; cpuMs: number; rss: number } | null {
  const [a, b, c] = line.trim().split(",").map(Number);
  return a !== undefined && b !== undefined && c !== undefined && [a, b, c].every(Number.isFinite) ? { epochMs: a, cpuMs: b, rss: c } : null;
}

/** Process CPU as a share of the whole machine between two readings. Pure. */
export function procCpuPct(prev: { epochMs: number; cpuMs: number }, cur: { epochMs: number; cpuMs: number }, cores: number): number {
  const wall = cur.epochMs - prev.epochMs;
  if (!(wall > 0) || !(cores > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round(((cur.cpuMs - prev.cpuMs) / wall / cores) * 1000) / 10));
}

/** Samples onto the video clock: outside it (before, paused, after) they are
 * dropped. Pure. */
export function convertPerfSamples(raw: readonly RawPerfSample[], clock: { startMs: number; endSec: number; spans?: ClockSpan[] }): PerfSample[] {
  const out: PerfSample[] = [];
  for (const { epochMs, ...rest } of raw) {
    const t = clock.spans?.length ? videoTimeSec(epochMs, clock.spans) : (epochMs - clock.startMs) / 1000;
    if (t === null || t < 0 || t > clock.endSec) continue;
    out.push({ t: Math.round(t * 1000) / 1000, ...rest });
  }
  return out;
}

/** The largest value, by a loop: Math.max(...xs) throws past the argument
 * limit, which a long session's samples reach (#488). */
function peak(xs: readonly number[], floor = -Infinity): number {
  let m = floor;
  for (const x of xs) if (x > m) m = x;
  return m;
}

/** Peaks and busy stretches. Pure. */
export function summarizePerf(samples: readonly PerfSample[], proc?: { pid: number; exe?: string }): PerfSummary {
  const procCpu = samples.filter((s) => s.cpu !== undefined);
  const rss = samples.filter((s) => s.rssMB !== undefined);
  const usage = (s: PerfSample) => (procCpu.length ? (s.cpu ?? 0) : s.sysCpu);
  const busy: PerfSummary["busy"] = [];
  let from: number | null = null;
  let last = 0;
  for (const s of samples) {
    if (usage(s) >= BUSY_CPU_PCT) {
      from ??= s.t;
      last = s.t;
    } else if (from !== null) {
      if (last - from >= 2) busy.push({ start: from, end: last });
      from = null;
    }
  }
  if (from !== null && last - from >= 2) busy.push({ start: from, end: last });
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return {
    samples: samples.length,
    peakSysCpu: r1(peak(samples.map((s) => s.sysCpu), 0)),
    ...(procCpu.length ? { peakCpu: r1(peak(procCpu.map((s) => s.cpu!))) } : {}),
    ...(rss.length ? { peakRssMB: r1(peak(rss.map((s) => s.rssMB!))), rssGrowthMB: r1(rss.at(-1)!.rssMB! - rss[0]!.rssMB!) } : {}),
    busy,
    ...(proc ? { process: proc } : {}),
  };
}

export function formatPerfJsonl(samples: readonly PerfSample[]): string {
  return samples.map((s) => JSON.stringify(s)).join("\n") + (samples.length ? "\n" : "");
}

export function parsePerfJsonl(text: string): PerfSample[] {
  const out: PerfSample[] = [];
  for (const row of text.split(/\r?\n/)) {
    if (!row.trim()) continue;
    try {
      const sample = normalizePerfSample(JSON.parse(row));
      if (sample) out.push(sample);
    } catch {
      /* a torn line */
    }
  }
  return out;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One sample as read from a track, which a caller may have written (#502):
 * the time and both machine figures are required; a process figure of the
 * wrong shape is dropped, so it cannot turn a peak into NaN. Pure. */
function normalizePerfSample(raw: unknown): PerfSample | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<PerfSample>;
  if (!finite(s.t) || !finite(s.sysCpu) || !finite(s.sysMem)) return null;
  const out = { ...(s as PerfSample) };
  if (out.cpu !== undefined && !finite(out.cpu)) delete out.cpu;
  if (out.rssMB !== undefined && !finite(out.rssMB)) delete out.rssMB;
  return out;
}

/** `<recording>.perf.jsonl` (rec.mp4.perf.jsonl), or the earlier
 * `rec.perf.jsonl` when only that exists (#394). */
export function perfPath(recording: string): string {
  return existingSidecarPath(recording, "perf.jsonl");
}

/** The PowerShell loop that reads one process every interval; it ends when
 * the process or the server is gone. */
export function procLoopScript(pid: number, parentPid: number, intervalMs: number): string {
  return (
    "$ErrorActionPreference='SilentlyContinue';" +
    `while($true){$p=Get-Process -Id ${pid};if(-not $p -or -not (Get-Process -Id ${parentPid})){break};` +
    "$t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();" +
    "[Console]::Out.WriteLine(\"$t,$($p.TotalProcessorTime.TotalMilliseconds),$($p.WorkingSet64)\");[Console]::Out.Flush();" +
    `Start-Sleep -Milliseconds ${intervalMs}}`
  );
}

/** One reading of the watched process and when it arrived. */
interface ProcReading {
  at: number;
  cpu: number;
  rssMB: number;
}

/** The process fields for a sample taken at `nowMs`: the latest reading while
 * it is at most about two intervals old, else nothing. A process that exited
 * (or a reader that stalled) must not keep its last CPU and memory on every
 * later sample (#452). Pure. */
export function freshProc(reading: ProcReading | null, nowMs: number, intervalMs: number): { cpu?: number; rssMB?: number } {
  if (!reading || nowMs - reading.at > intervalMs * 2.5) return {};
  return { cpu: reading.cpu, rssMB: reading.rssMB };
}

/** Samples the machine (and optionally one process) until stopped. */
export class PerfSampler {
  private samples: RawPerfSample[] = [];
  private keepMs: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private child: ChildProcess | null = null;
  private proc: ProcReading | null = null;

  constructor(private readonly pid?: number, private readonly intervalMs = PERF_INTERVAL_MS) {}

  start(): void {
    let prev = cpus();
    const cores = prev.length || 1;
    if (this.pid !== undefined) {
      this.child = spawnPowerShellHelper(procLoopScript(this.pid, process.pid, this.intervalMs));
      this.child.on("error", () => {
        this.child = null;
      });
      let last: { epochMs: number; cpuMs: number } | null = null;
      let pending = "";
      this.child.stdout?.on("data", (d: Buffer) => {
        pending += d.toString();
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const r = parseProcLine(line);
          if (!r) continue;
          if (last) this.proc = { at: Date.now(), cpu: procCpuPct(last, r, cores), rssMB: Math.round(r.rss / 1048576) };
          last = r;
        }
      });
      // The loop ends with the process: its last reading is not the next one.
      const gone = () => {
        this.proc = null;
      };
      this.child.on("exit", gone);
      this.child.stdout?.on("end", gone);
    }
    this.timer = setInterval(() => {
      const now = cpus();
      const total = totalmem();
      this.samples.push({
        epochMs: Date.now(),
        sysCpu: cpuBusyPct(prev, now),
        sysMem: total > 0 ? Math.round(((total - freemem()) / total) * 1000) / 10 : 0,
        ...freshProc(this.proc, Date.now(), this.intervalMs),
      });
      prev = now;
      if (this.keepMs !== null) {
        const since = Date.now() - this.keepMs;
        const first = this.samples.findIndex((s) => s.epochMs >= since);
        if (first > 0) this.samples.splice(0, first);
      }
    }, this.intervalMs);
    this.timer.unref();
  }

  /** Keep only the last `ms` of samples, as a replay buffer does (#563). */
  keepFor(ms: number): void {
    this.keepMs = ms;
  }

  /** The samples so far, without stopping (#563). */
  snapshot(): RawPerfSample[] {
    return [...this.samples];
  }

  stop(): RawPerfSample[] {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.child?.kill();
    this.child = null;
    return this.samples;
  }
}
