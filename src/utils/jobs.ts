/**
 * Long-running edit jobs (#81).
 *
 * Edit tools used to run ffmpeg with a fixed 5-20 minute timeout, wrote
 * straight to the output path, and reported nothing until they finished. A
 * long recording could time out partway, leave a truncated file at `output`
 * (which then blocked a retry with "Output already exists"), and the agent had
 * no idea how far it got. runEditJob fixes all three:
 *
 * - the timeout scales with the media's duration (env override available);
 * - ffmpeg writes a `.partial` sibling that is renamed onto `output` only on
 *   success and deleted on any failure, timeout, or cancellation;
 * - `-progress pipe:1` is parsed and forwarded as MCP progress notifications
 *   when the request carried a progressToken.
 *
 * Running jobs are tracked so a server shutdown can cancel them and remove
 * their partials before exiting (#237).
 */
import { basename, dirname, extname, join } from "node:path";
import { closeSync, existsSync, linkSync, openSync, readdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { errorMessage, ScreencastError } from "./errors.js";
import { assertOverwriteAllowed, takeOutputGrant } from "./paths.js";
import { MEDIA_RENAME_WAIT_MS, renameWithRetryAsync } from "./fileLock.js";
import { runFfmpeg, StallError } from "./ffmpeg.js";
import { evenVideoArgs } from "./encode.js";
import { envFlagOn } from "./envFlag.js";

/** The `extra` argument the SDK passes to every tool callback. */
export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Env var that overrides every edit job's timeout, in milliseconds. */
export const JOB_TIMEOUT_ENV = "SCREENCAST_JOB_TIMEOUT_MS";
/** Floor for a duration-scaled timeout. */
export const BASE_TIMEOUT_MS = 10 * 60_000;
/** An edit job whose ffmpeg writes nothing (not even -progress) this long is
 * hung, not slow (#281). */
const EDIT_STALL_MS = 90_000;
/** Timeout when the media's duration could not be probed. */
export const UNKNOWN_DURATION_TIMEOUT_MS = 30 * 60_000;
/** Allow this many seconds of wall-clock time per second of media. A slow
 * preset on a laptop runs around real time; 4x leaves ample headroom. */
const SECONDS_PER_MEDIA_SECOND = 4;

/** The longest delay setTimeout keeps: Node fires a longer one after 1 ms (#602). */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Timeout for a job over `durationSec` of media: max(base, duration * 4x),
 * or the env override when it is a positive integer. */
export function jobTimeoutMs(
  durationSec: number | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = Number(env[JOB_TIMEOUT_ENV]);
  if (Number.isInteger(override) && override > 0) return Math.min(override, MAX_TIMER_MS);
  if (durationSec == null || !(durationSec > 0)) return UNKNOWN_DURATION_TIMEOUT_MS;
  return Math.min(MAX_TIMER_MS, Math.max(BASE_TIMEOUT_MS, Math.ceil(durationSec * SECONDS_PER_MEDIA_SECOND * 1000)));
}

/** `dir/name.partial.<tag>.ext`: keeps the extension so ffmpeg picks the same
 * muxer. The tag is random per job (#389), so a job never writes over a file
 * that happens to sit at a fixed sibling name, or over another job's partial. */
export function partialPath(output: string, tag: string = randomBytes(4).toString("hex")): string {
  const ext = extname(output);
  return join(dirname(output), `${basename(output, ext)}.partial.${tag}${ext}`);
}

/** The partial files of jobs writing `output` that are on disk now. */
export function partialsOf(output: string): string[] {
  const ext = extname(output);
  const prefix = `${basename(output, ext)}.partial.`;
  try {
    return readdirSync(dirname(output))
      .filter((f) => f.startsWith(prefix) && f.endsWith(ext) && /^[0-9a-f]{8}$/.test(f.slice(prefix.length, f.length - ext.length)))
      .map((f) => join(dirname(output), f));
  } catch {
    return [];
  }
}

/** Create a new, empty partial for `output` (exclusively: never an existing
 * file), so ffmpeg's -y and the failure cleanup only touch this job's file. */
function createPartial(output: string): string {
  for (let attempt = 0; ; attempt++) {
    const partial = partialPath(output);
    try {
      closeSync(openSync(partial, "wx"));
      return partial;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 4) throw error;
    }
  }
}

/** Point a builder's args at `partial` instead of `output`. Builders put the
 * output path last; replacing the last occurrence leaves an identical input
 * path (rare, but legal with overwrite) untouched. */
export function retargetOutput(args: string[], output: string, partial: string): string[] {
  const i = args.lastIndexOf(output);
  if (i === -1) {
    throw new ScreencastError(`Internal error: output path ${output} is not in the ffmpeg arguments.`);
  }
  const next = [...args];
  next[i] = partial;
  return next;
}

/** Feed `-progress pipe:1` output in chunks; returns the latest media time in
 * seconds seen so far. Lines can split across chunks, so it buffers. */
export function createProgressParser(): (chunk: string) => number | null {
  let buffer = "";
  let latest: number | null = null;
  return (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      // out_time_us is microseconds; ffmpeg's out_time_ms is also microseconds
      // (a long-standing naming bug), so either works as a fallback.
      const m = line.match(/^out_time_(?:us|ms)=(\d+)$/);
      if (m) latest = Number(m[1]) / 1_000_000;
    }
    return latest;
  };
}

/** A progress callback that forwards to the client as MCP progress
 * notifications, or undefined when the request asked for none. Updates are
 * throttled to whole-percent steps. */
export function progressReporter(extra: ToolExtra | undefined): ((fraction: number) => void) | undefined {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra) return undefined;
  let lastPercent = -1;
  return (fraction) => {
    const percent = Math.floor(Math.max(0, Math.min(1, fraction)) * 100);
    if (percent <= lastPercent) return;
    lastPercent = percent;
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: percent, total: 100 },
      })
      .catch(() => {
        /* a client that went away must not fail the job */
      });
  };
}

interface EditJob {
  /** The final output path (already validated by resolveOutput). */
  output: string;
  /** Duration of the media the job writes, for timeout scaling and progress. */
  durationSec?: number | null;
  /** Duration of the media ffmpeg must decode, when it differs from the
   * output's (speed, cut_idle, pipeline): the timeout scales with the longer
   * of the two (#237). */
  inputDurationSec?: number | null;
  /** The tool callback's `extra`, for progress and cancellation. */
  extra?: ToolExtra;
  /** The share of the tool's progress this pass reports, [from, to] in 0-1,
   * when other passes ran before it (#487). Default the whole range. */
  span?: readonly [number, number];
}

interface ActiveJob {
  /** The edit's partial file; none for an auxiliary pass. */
  partial?: string;
  controller: AbortController;
  done: Promise<void>;
  /** ffmpeg succeeded: the partial is the finished edit, waiting to be
   * renamed, and a shutdown keeps it (#635). */
  finished?: boolean;
}

/** Edit jobs in flight, so a shutdown can cancel them and remove their
 * partials before the process exits (#237). */
const activeJobs = new Set<ActiveJob>();
let jobsClosed = false;

/** Run an ffmpeg edit job atomically: write a .partial sibling, rename it onto
 * the output on success, and delete it on any failure. */
export async function runEditJob(args: string[], job: EditJob): Promise<void> {
  if (jobsClosed) throw new ScreencastError("The server is shutting down; the edit was not started.");
  // Check the args point at the output before creating anything on disk.
  retargetOutput(args, job.output, job.output);
  // Whether this call may replace a file at its output, as resolveOutput
  // decided when the call started; publishOutput applies it at the end.
  const grant = takeOutputGrant(job.output);
  const partial = createPartial(job.output);
  const report = progressReporter(job.extra);
  const duration = job.durationSec != null && job.durationSec > 0 ? job.durationSec : null;
  // Size the timeout by whichever is longer: the input ffmpeg decodes or the
  // output it encodes (a slow-motion speed writes more than it reads).
  const input = job.inputDurationSec != null && job.inputDurationSec > 0 ? job.inputDurationSec : null;
  const decoded = input !== null && duration !== null ? Math.max(input, duration) : (input ?? duration);
  // An odd-sized source would make a 4:2:0 encode fail (#615).
  const ffArgs = ["-progress", "pipe:1", "-nostats", ...retargetOutput(evenVideoArgs(args), job.output, partial)];
  const controller = new AbortController();
  const signal = job.extra?.signal ? AbortSignal.any([job.extra.signal, controller.signal]) : controller.signal;
  let finish!: () => void;
  const active: ActiveJob = { partial, controller, done: new Promise((r) => (finish = r)) };
  activeJobs.add(active);
  // Opt-in tracing (#281): start, a heartbeat while it runs, and the end, so a
  // hang shows whether ffmpeg was still working, done, or silent.
  const trace = traceJob(job.output);
  let kept = false;
  try {
    await runWatched(ffArgs, jobTimeoutMs(decoded), signal, spanned(report, job.span), duration, trace, () => rmSync(partial, { force: true }));
    active.finished = true;
    try {
      await publishOutput(partial, job.output, grant);
    } catch (err) {
      // The edit is done: keep it and say where, rather than delete minutes
      // of work over a file someone has open (#458).
      kept = true;
      throw new ScreencastError(
        `The edit finished but could not be moved onto ${job.output} (${errorMessage(err)}); ` +
          `it is kept as ${partial}. Close whatever has ${basename(job.output)} open, or rename the file yourself.`,
      );
    }
    report?.(1);
    trace?.end("done");
  } catch (error) {
    trace?.end(`failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    if (!kept) rmSync(partial, { force: true });
    throw error;
  } finally {
    trace?.stop();
    activeJobs.delete(active);
    finish();
  }
}

/** Move a finished partial onto its output. A file that appeared at the
 * output while the edit ran is replaced only if the call was allowed to
 * overwrite it, judged again now, not when the call started. */
async function publishOutput(partial: string, output: string, grant: boolean | undefined): Promise<void> {
  if (grant === false) {
    try {
      // A hard link fails if the output exists: no window to replace it.
      linkSync(partial, output);
      try {
        rmSync(partial, { force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        /* published already; a stray second name is all that is left */
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ScreencastError(`${output} appeared while the edit ran and was not replaced (overwrite was not given).`);
      }
      // No hard links on this volume: check, then rename.
      if (existsSync(output)) throw new ScreencastError(`${output} appeared while the edit ran and was not replaced (overwrite was not given).`);
    }
  } else if (grant === true && existsSync(output)) {
    assertOverwriteAllowed(output);
  }
  await renameWithRetryAsync(partial, output, MEDIA_RENAME_WAIT_MS);
}

/** A progress callback limited to `span` of the whole, or the callback as is. */
function spanned(report: ((f: number) => void) | undefined, span: readonly [number, number] | undefined): ((f: number) => void) | undefined {
  if (!report || !span) return report;
  const [from, to] = span;
  return (f) => report(from + Math.max(0, Math.min(1, f)) * (to - from));
}

/** One ffmpeg pass with -progress already in `ffArgs`: progress over
 * `duration`, and a stall watchdog. Life is the output time moving, not just
 * progress lines: a run that reports progress but never writes a frame is
 * hung too (#281). -progress writes every half second while ffmpeg works, so
 * a pass whose output time has not moved for EDIT_STALL_MS is hung (seen on
 * loaded and arm64 CI runners): it is killed and run once more, after
 * `beforeRetry`, rather than wait out the whole timeout. */
async function runWatched(
  ffArgs: string[],
  timeoutMs: number,
  signal: AbortSignal,
  report: ((fraction: number) => void) | undefined,
  duration: number | null,
  trace: ReturnType<typeof traceJob>,
  beforeRetry: () => void,
): Promise<void> {
  const run = () => {
    const parse = createProgressParser();
    const advance = createProgressParser();
    let lastT: number | null = null;
    const progressed = (chunk: string) => {
      const t = advance(chunk);
      if (t === null || t === lastT) return false;
      lastT = t;
      return true;
    };
    return runFfmpeg(ffArgs, timeoutMs, {
      signal,
      stallMs: EDIT_STALL_MS,
      progressed,
      onStdout: (chunk) => {
        trace?.output(chunk.length);
        if (!report || !duration) return;
        const t = parse(chunk);
        if (t !== null) {
          trace?.progress(t);
          report(t / duration);
        }
      },
    });
  };
  try {
    await run();
  } catch (error) {
    if (!(error instanceof StallError) || signal.aborted) throw error;
    process.stderr.write(`${error.message} Retrying once.
`);
    beforeRetry();
    await run();
  }
}

/** A pass an edit needs before its final encode (a vidstab detect, a
 * two-pass first pass), run like the edit itself (#487): refused once the
 * server is shutting down, cancelled by it, watched for stalls, and
 * reporting its `span` of the tool's progress. It writes no output of its
 * own to keep, so there is no partial. */
export async function runAuxJob(args: string[], job: Omit<EditJob, "output">): Promise<void> {
  if (jobsClosed) throw new ScreencastError("The server is shutting down; the edit was not started.");
  const duration = job.durationSec != null && job.durationSec > 0 ? job.durationSec : null;
  const input = job.inputDurationSec != null && job.inputDurationSec > 0 ? job.inputDurationSec : null;
  const decoded = input !== null && duration !== null ? Math.max(input, duration) : (input ?? duration);
  const controller = new AbortController();
  const signal = job.extra?.signal ? AbortSignal.any([job.extra.signal, controller.signal]) : controller.signal;
  let finish!: () => void;
  const active: ActiveJob = { controller, done: new Promise((r) => (finish = r)) };
  activeJobs.add(active);
  try {
    await runWatched(["-progress", "pipe:1", "-nostats", ...args], jobTimeoutMs(decoded), signal, spanned(progressReporter(job.extra), job.span), duration, undefined, () => {});
  } finally {
    activeJobs.delete(active);
    finish();
  }
}

/** Set to 1 to trace edit jobs on stderr (#281). */
const DEBUG_JOBS_ENV = "SCREENCAST_DEBUG_JOBS";

/** A job tracer, or undefined when tracing is off. */
function traceJob(output: string) {
  if (!envFlagOn(process.env[DEBUG_JOBS_ENV])) return undefined;
  const name = basename(output);
  const started = Date.now();
  let bytes = 0;
  let lastOutputAt = started;
  let lastT: number | null = null;
  const log = (msg: string) => process.stderr.write(`[job ${name}] ${((Date.now() - started) / 1000).toFixed(1)}s ${msg}\n`);
  log("start");
  const beat = setInterval(
    () => log(`running: ${bytes} B of progress output, last ${((Date.now() - lastOutputAt) / 1000).toFixed(1)}s ago, out_time ${lastT ?? "none"}`),
    30_000,
  );
  beat.unref();
  return {
    output: (n: number) => {
      bytes += n;
      lastOutputAt = Date.now();
    },
    progress: (t: number) => {
      lastT = t;
    },
    end: (how: string) => log(how),
    stop: () => clearInterval(beat),
  };
}

/** Number of edit jobs in flight. */
export function activeEditJobs(): number {
  return activeJobs.size;
}

/** Shutdown: refuse new edit jobs, cancel the running ones, wait up to
 * `graceMs` for their ffmpeg to exit, and delete any partial left behind.
 * Returns how many jobs were cancelled. Never throws. */
export async function abortEditJobs(graceMs = 3_000): Promise<number> {
  jobsClosed = true;
  const jobs = [...activeJobs];
  if (jobs.length === 0) return 0;
  for (const job of jobs) job.controller.abort();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(jobs.map((j) => j.done)),
    new Promise<void>((r) => (timer = setTimeout(r, graceMs))),
  ]);
  clearTimeout(timer);
  for (const job of jobs) {
    // A finished edit still waiting for its rename is kept, as runEditJob
    // promises (#635).
    if (!job.partial || job.finished) continue;
    try {
      rmSync(job.partial, { force: true });
    } catch {
      /* still held by an ffmpeg that has not exited; nothing more to do */
    }
  }
  return jobs.length;
}

/** The edit tools import it from here with runEditJob (#310). */
export { probeDuration } from "./ffmpeg.js";
