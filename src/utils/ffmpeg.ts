/**
 * ffmpeg / ffprobe discovery and invocation.
 *
 * ffmpeg and ffprobe are EXTERNAL dependencies. They are detected on PATH (or
 * via the FFMPEG_PATH / FFPROBE_PATH env overrides) and a missing binary
 * produces a clear ScreencastError with an install hint, rather than a cryptic
 * spawn failure deep inside a tool call.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { release as osRelease, tmpdir } from "node:os";
import { join } from "node:path";
import { ScreencastError } from "./errors.js";
import { buildProbeArgs, parseMediaInfo, type MediaInfo } from "./probe.js";
import { logFfmpegWarnings } from "./logging.js";
import { resolveProgram } from "./programs.js";

const INSTALL_HINT =
  "ffmpeg and ffprobe must be installed and on PATH (or set FFMPEG_PATH / " +
  "FFPROBE_PATH). Windows: `winget install Gyan.FFmpeg` or `choco install " +
  "ffmpeg`. macOS: `brew install ffmpeg`. Linux: `apt install ffmpeg`.";

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
}

/** FFMPEG_PATH / FFPROBE_PATH, or the bare name, resolved to a path: a bare
 * name is found on PATH's absolute entries, never in the current directory.
 * Null when it is not found. */
function resolveBinary(envVar: string, fallback: string): string | null {
  // Trimmed like doctor reads it, so a stray space cannot make the two
  // disagree about which binary is in use (#361).
  const override = process.env[envVar]?.trim();
  return resolveProgram(override ? override : fallback);
}

/** Where ffmpeg and ffprobe resolve, without running them; null for one that
 * is not found. */
export function ffmpegBinaries(): { ffmpeg: string | null; ffprobe: string | null } {
  return { ffmpeg: resolveBinary("FFMPEG_PATH", "ffmpeg"), ffprobe: resolveBinary("FFPROBE_PATH", "ffprobe") };
}

/** How long `bin -version` may take before the binary counts as not working. */
const BINARY_CHECK_TIMEOUT_MS = 10_000;

/** Return true if `bin -version` runs and exits 0. */
export function binaryWorks(bin: string): boolean {
  try {
    // A binary that hangs would block the server's one thread (#603).
    const res = spawnSync(bin, ["-version"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: BINARY_CHECK_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Detect ffmpeg + ffprobe. Returns the resolved binary names/paths, or throws a
 * ScreencastError with an install hint naming whichever binary is missing.
 */
export function detectFfmpeg(): FfmpegTools {
  const { ffmpeg, ffprobe } = ffmpegBinaries();
  const missing: string[] = [];
  if (ffmpeg === null || !binaryWorks(ffmpeg)) missing.push("ffmpeg");
  if (ffprobe === null || !binaryWorks(ffprobe)) missing.push("ffprobe");
  if (ffmpeg === null || ffprobe === null || missing.length > 0) {
    throw new ScreencastError(
      `Required ${missing.join(" and ")} not found on PATH.`,
      INSTALL_HINT,
    );
  }
  return { ffmpeg, ffprobe };
}

let cached: FfmpegTools | null = null;

/** Cached variant for per-call guards. Re-detects only after a failure. */
export function requireFfmpeg(): FfmpegTools {
  if (cached) return cached;
  cached = detectFfmpeg();
  return cached;
}

let wgc: boolean | null = null;

/** The oldest Windows build whose Windows Graphics Capture gfxcapture uses
 * (capture by window handle, cursor toggle): Windows 10 2004 (#597). */
export const WGC_MIN_BUILD = 19041;

/** The Windows build number (10.0.<build>), or null elsewhere or unreadable. */
export function windowsBuild(release: string = osRelease()): number | null {
  if (process.platform !== "win32") return null;
  const n = Number(release.split(".")[2]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** True when this ffmpeg has the gfxcapture source (Windows Graphics Capture,
 * FFmpeg 8+ on Windows). Probed once; false below WGC_MIN_BUILD. */
export function wgcAvailable(): boolean {
  if (wgc !== null) return wgc;
  if (process.platform !== "win32") return (wgc = false);
  // Window capture by handle without the cursor needs Windows 10 2004 (#597);
  // older builds fall back to gdigrab instead of an ffmpeg error.
  const build = windowsBuild();
  if (build !== null && build < WGC_MIN_BUILD) return (wgc = false);
  try {
    const res = spawnSync(requireFfmpeg().ffmpeg, ["-hide_banner", "-h", "filter=gfxcapture"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    wgc = /gfxcapture AVOptions/.test(res.stdout ?? "");
  } catch {
    wgc = false;
  }
  return wgc;
}

const filterCache = new Map<string, boolean>();

/** True when this ffmpeg build has the named filter (e.g. whisper needs
 * --enable-whisper, subtitles needs libass). Probed once per name. */
export function hasFilter(name: string): boolean {
  const cached = filterCache.get(name);
  if (cached !== undefined) return cached;
  let found: boolean;
  try {
    const res = spawnSync(requireFfmpeg().ffmpeg, ["-hide_banner", "-h", `filter=${name}`], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    found = new RegExp(`^Filter ${name}\\b`, "m").test(res.stdout ?? "");
  } catch {
    found = false;
  }
  filterCache.set(name, found);
  return found;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Short jobs get no stdin: none of them read it, and ffmpeg (and dshow
 * device enumeration) can otherwise block on an open, never-written pipe until
 * the job timeout (#281). */
const SHORT_JOB_STDIO: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];

interface RunCaptureOptions {
  /** Called with each stdout chunk as it arrives (e.g. `-progress pipe:1`). */
  onStdout?: (chunk: string) => void;
  /** Kill the child and reject when this signal aborts (a cancelled request). */
  signal?: AbortSignal;
  /** Kill the child and reject with a StallError when it writes nothing at
   * all (stdout or stderr) for this long. For jobs that report progress. */
  stallMs?: number;
  /** With stallMs: only a stdout chunk this returns true for counts as life.
   * An edit job passes "the output time moved", so ffmpeg that keeps writing
   * progress lines without ever producing a frame is caught too (#281). */
  progressed?: (stdoutChunk: string) => boolean;
}

/** The end of a failed run's stderr for an error message: its last `lines`
 * lines, joined by `sep`. One place for it (#501). */
export function stderrTail(stderr: string, lines = 6, sep = "\n"): string {
  return stderr.trim().split("\n").slice(-lines).join(sep);
}

/** The error for a helper run (a scan, a probe) that exited non-zero:
 * "<what> failed (exit N): " and the last 400 characters of its stderr. */
export function runFailure(what: string, res: { code: number | null; stderr: string }): ScreencastError {
  return new ScreencastError(`${what} failed (exit ${res.code}): ${res.stderr.trim().slice(-400)}`);
}

/** A child that went silent for RunCaptureOptions.stallMs and was killed. */
export class StallError extends ScreencastError {}

/** Run a binary to completion, capturing stdout/stderr. Used for ffprobe and
 * short ffmpeg edit jobs (not for long-running captures). */
export function runCapture(
  bin: string,
  args: string[],
  timeoutMs = 5 * 60 * 1000,
  opts: RunCaptureOptions = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: SHORT_JOB_STDIO });
    let stdout = "";
    let stderr = "";
    // On a timeout or cancel, settle only once the child has actually exited:
    // on Windows a file the dying process still holds open cannot be deleted
    // yet, so a caller cleaning up its output would hit EPERM. A short grace
    // timer still settles if 'close' never arrives.
    let killError: ScreencastError | null = null;
    let graceTimer: NodeJS.Timeout | undefined;
    const kill = (error: ScreencastError) => {
      if (killError) return;
      killError = error;
      child.kill("SIGKILL");
      graceTimer = setTimeout(() => reject(error), 5_000);
    };
    const onAbort = () => kill(new ScreencastError(`${bin} was cancelled.`));
    const timer = setTimeout(
      () => kill(new ScreencastError(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s.`)),
      timeoutMs,
    );
    // Silence watchdog: any output pushes it back.
    let stallTimer: NodeJS.Timeout | undefined;
    const armStall = () => {
      if (!opts.stallMs) return;
      clearTimeout(stallTimer);
      const what = opts.progressed ? "made no progress" : "wrote nothing";
      stallTimer = setTimeout(
        () => kill(new StallError(`${bin} ${what} for ${Math.round(opts.stallMs! / 1000)}s and was stopped.`)),
        opts.stallMs,
      );
    };
    armStall();
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(stallTimer);
      clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    // Decode per stream, not per chunk: a UTF-8 character split across two
    // pipe reads would become U+FFFD on both sides (#487).
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (d) => {
      const s = String(d);
      if (!opts.progressed || opts.progressed(s)) armStall();
      stdout += s;
      opts.onStdout?.(s);
    });
    child.stderr?.on("data", (d) => {
      if (!opts.progressed) armStall();
      stderr += String(d);
    });
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      if (killError) reject(killError);
      else resolve({ code, stdout, stderr });
    });
  });
}

/** Filter options ffmpeg can also read from a file as `-/option path`. */
const SCRIPTABLE_OPTS = new Set(["-vf", "-af", "-filter_complex", "-lavfi", "-filter:v", "-filter:a"]);
/** Filter values longer than this go to a file. Windows caps a whole command
 * line at 32,767 characters, so a long zoom or cut graph cannot go inline (#225). */
export const MAX_INLINE_FILTER = 8_000;

/** Pre-FFmpeg 7 spellings of the file-reading filter options. 7.0 added the
 * generic `-/option file` form, and these are deprecated in it. */
const LEGACY_SCRIPT_OPTS: Record<string, string> = {
  "-vf": "-filter_script:v",
  "-filter:v": "-filter_script:v",
  "-af": "-filter_script:a",
  "-filter:a": "-filter_script:a",
  "-filter_complex": "-filter_complex_script",
  "-lavfi": "-filter_complex_script",
};

let modernScripts: boolean | null = null;

/** True when ffmpeg reads `-/option file` (FFmpeg 7+, libavutil 59+). Older
 * builds, like the apt ffmpeg on Ubuntu, need the legacy options. Probed once. */
function supportsOptionFiles(): boolean {
  if (modernScripts !== null) return modernScripts;
  try {
    const res = spawnSync(requireFfmpeg().ffmpeg, ["-hide_banner", "-version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    const avutil = /^\s*libavutil\s+(\d+)\./m.exec(res.stdout ?? "");
    modernScripts = avutil?.[1] === undefined || Number(avutil[1]) >= 59;
  } catch {
    modernScripts = true;
  }
  return modernScripts;
}

/** Move long filter values into temp files read with ffmpeg's `-/option file`
 * syntax (FFmpeg 7+; the legacy `-filter_script` options on older builds).
 * Returns the new args and a cleanup that deletes the files. */
export function scriptLongFilters(args: string[], modern?: boolean): { args: string[]; cleanup: () => void } {
  let dir: string | null = null;
  const out = [...args];
  for (const [i, a] of args.entries()) {
    const opt = args[i - 1];
    if (opt === undefined || !SCRIPTABLE_OPTS.has(opt) || a.length <= MAX_INLINE_FILTER) continue;
    dir ??= mkdtempSync(join(tmpdir(), "screencast-filter-"));
    const file = join(dir, `filter${i}.txt`);
    writeFileSync(file, a);
    modern ??= supportsOptionFiles();
    out[i - 1] = modern ? `-/${opt.slice(1)}` : (LEGACY_SCRIPT_OPTS[opt] ?? opt);
    out[i] = file;
  }
  const d = dir;
  return { args: out, cleanup: () => d && rmSync(d, { recursive: true, force: true }) };
}

/** Options for runFfmpegBuffer / runFfmpegFrames. */
type StreamOptions = Pick<RunCaptureOptions, "signal">;

/** Run ffmpeg and return its stdout as raw bytes (e.g. `-f rawvideo -`), which
 * runCapture's text decoding would corrupt. Rejects on a non-zero exit. */
export async function runFfmpegBuffer(args: string[], timeoutMs = 30_000, opts: StreamOptions = {}): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await streamFfmpeg(args, timeoutMs, (d) => chunks.push(d), opts);
  return Buffer.concat(chunks);
}

/** Run ffmpeg writing raw fixed-size frames to stdout (`-f rawvideo -`) and
 * call `onFrame` with each one as it arrives, so memory stays bounded however
 * long the input is (#241). Each frame is a fresh buffer the callback may keep.
 * A trailing partial frame is dropped. Rejects on a non-zero exit. */
export async function runFfmpegFrames(
  args: string[],
  frameBytes: number,
  onFrame: (frame: Buffer) => void,
  timeoutMs = 30_000,
  opts: StreamOptions = {},
): Promise<number> {
  if (!(frameBytes > 0)) throw new ScreencastError("frameBytes must be positive.");
  let pending: Buffer = Buffer.alloc(0);
  let count = 0;
  await streamFfmpeg(args, timeoutMs, (d) => {
    pending = pending.length ? Buffer.concat([pending, d]) : d;
    let o = 0;
    for (; o + frameBytes <= pending.length; o += frameBytes) {
      onFrame(Buffer.from(pending.subarray(o, o + frameBytes)));
      count++;
    }
    pending = pending.subarray(o);
  }, opts);
  return count;
}

function streamFfmpeg(
  rawArgs: string[],
  timeoutMs: number,
  onData: (d: Buffer) => void,
  opts: StreamOptions,
): Promise<void> {
  const { ffmpeg } = requireFfmpeg();
  const { args, cleanup } = scriptLongFilters(rawArgs);
  return new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: SHORT_JOB_STDIO });
    let stderr = "";
    // As in runCapture: on a timeout, cancel, or onData error, settle only once
    // the child has exited, with a grace timer in case 'close' never arrives.
    let killError: unknown = null;
    let graceTimer: NodeJS.Timeout | undefined;
    const kill = (error: unknown) => {
      if (killError) return;
      killError = error;
      child.kill("SIGKILL");
      graceTimer = setTimeout(() => reject(error), 5_000);
    };
    const onAbort = () => kill(new ScreencastError("ffmpeg was cancelled."));
    const timer = setTimeout(
      () => kill(new ScreencastError(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s.`)),
      timeoutMs,
    );
    const settle = () => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d: Buffer) => {
      if (killError) return;
      try {
        onData(d);
      } catch (error) {
        kill(error);
      }
    });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (d) => (stderr += String(d)));
    child.on("error", (err) => {
      settle();
      reject(err);
    });
    child.on("close", (code) => {
      settle();
      if (killError) reject(killError);
      else if (code === 0) resolve();
      else reject(new ScreencastError(`ffmpeg failed (exit ${code}):\n${stderrTail(stderr)}`));
    });
  }).finally(cleanup);
}

/** Run an ffmpeg edit job and reject with the tail of stderr on non-zero exit. */
export async function runFfmpeg(
  args: string[],
  timeoutMs?: number,
  opts: RunCaptureOptions = {},
): Promise<void> {
  const { ffmpeg } = requireFfmpeg();
  const scripted = scriptLongFilters(args);
  try {
    const res = await runCapture(ffmpeg, scripted.args, timeoutMs, opts);
    if (res.code !== 0) {
      const tail = stderrTail(res.stderr);
      throw new ScreencastError(`ffmpeg failed (exit ${res.code}):\n${tail}`);
    }
    // A job that succeeds can still warn (a dropped frame, a guessed layout);
    // the client sees that as a log message rather than nothing (#222).
    logFfmpegWarnings(res.stderr);
  } finally {
    scripted.cleanup();
  }
}

/** A file's duration in seconds, or null when it is missing or cannot be
 * probed (no ffprobe included). Never throws: callers use it to size timeouts
 * and progress and to report a recording's length. `ffprobe` overrides the
 * detected binary. The one probeDuration (#310). */
export async function probeDuration(path: string, opts: { ffprobe?: string } = {}): Promise<number | null> {
  if (!existsSync(path)) return null;
  try {
    const res = await runCapture(opts.ffprobe ?? requireFfmpeg().ffprobe, buildProbeArgs(path), 30_000);
    if (res.code !== 0) return null;
    return parseMediaInfo(JSON.parse(res.stdout)).durationSec;
  } catch {
    return null;
  }
}

/** Probe a media file with ffprobe and return its flattened MediaInfo. Shared by
 * tools that need source dimensions or stream presence before building an edit.
 * `ffprobe` overrides the detected binary, and `signal` cancels the probe. */
export async function probeMedia(input: string, opts: { ffprobe?: string; signal?: AbortSignal } = {}): Promise<MediaInfo> {
  const ffprobe = opts.ffprobe ?? requireFfmpeg().ffprobe;
  const res = await runCapture(ffprobe, buildProbeArgs(input), 30_000, { signal: opts.signal });
  if (res.code !== 0) {
    throw runFailure("ffprobe", res);
  }
  const info = parseMediaInfo(JSON.parse(res.stdout));
  // Whatever the file is called: a playlist or list demuxer would open the
  // files it names, which no path check sees.
  const listFormat = (info.format ?? "").split(",").find((f) => LIST_FORMATS.has(f.trim()));
  if (listFormat) {
    throw new ScreencastError(`${input} is a ${listFormat} playlist or stream list, not a media file.`, "Pass the media file itself.");
  }
  return info;
}

/** ffprobe format names of demuxers that read other files or addresses. */
const LIST_FORMATS = new Set(["hls", "dash", "concat", "sdp", "rtp", "rtsp"]);
