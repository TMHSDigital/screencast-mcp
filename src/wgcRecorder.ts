/**
 * Recorder process for window recordings through Windows Graphics Capture
 * (#113). See utils/wgc.ts for why it exists. Started by start_recording as
 *
 *   node wgcRecorder.js '<WgcRecorderConfig as JSON>'
 *
 * and stopped like ffmpeg: "q" on stdin, stdin closing (the server went away),
 * the stop file appearing (a stop from another server instance, #182), or the
 * duration cap finalizes the file and exits 0. If the window closes, the
 * recording ends there too, with WGC_WINDOW_CLOSED_EXIT (#240); if the
 * capture ends any other way, the file is finalized and the recorder exits
 * with WGC_CAPTURE_FAILED_EXIT (#489). Every exit
 * path kills the grab, encoder and nudge children first (#208). Diagnostics go
 * to stderr; the first frame prints an ffmpeg-style "start:" banner the
 * session code reads.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import {
  buildWgcEncodeArgs,
  buildWgcGrabArgs,
  FrameAssembler,
  framesDue,
  framesToWrite,
  parseRawSize,
  nudgeScript,
  WGC_RESTORED_LINE,
  startBanner,
  yuv420FrameBytes,
  wgcStopFile,
  WGC_WINDOW_CLOSED_EXIT,
  WGC_CAPTURE_FAILED_EXIT,
  type WgcRecorderConfig,
} from "./utils/wgc.js";

/** Hold off writing (keeping the frames owed) once this many frames wait in
 * the encoder's pipe. */
const MAX_QUEUED_FRAMES = 4;

const cfg = JSON.parse(process.argv[2] ?? "{}") as WgcRecorderConfig;
/** Give up if the window produces no frame at all within this long. */
const FIRST_FRAME_TIMEOUT_MS = cfg.firstFrameTimeoutMs ?? 10_000;
const log = (s: string) => process.stderr.write(s.endsWith("\n") ? s : `${s}\n`);

const grab = spawn(cfg.ffmpeg, buildWgcGrabArgs(cfg.hwnd, cfg.fps, cfg.cursor !== false), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
// Tiny repaints for the whole recording; see nudgeScript.
// It also restores the window, without focus, if the user minimizes it;
// the recording holds the last frame until then.
const nudge = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", nudgeScript(cfg.hwnd, 200, process.pid, true)], {
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
});
nudge.stdout?.on("data", (d: Buffer) => {
  if (/restored/.test(d.toString())) log(WGC_RESTORED_LINE);
});
// A child that cannot start emits "error"; with no listener that crashed the
// recorder with a stack trace (#489). The repaint loop is only a help.
grab.on("error", (err) => {
  log(`wgc: could not start the capture: ${err.message}`);
  exitWith(1);
});
nudge.on("error", (err) => log(`wgc: could not start the repaint helper (an idle window may not repaint): ${err.message}`));

let grabErr = "";
/** The grab's latest stderr, kept after the size line too, to say why it ended. */
let grabTail = "";
const errorLines = (s: string) => s.split("\n").filter((l) => /error|fail|invalid/i.test(l)).slice(-3).join(" ");
let size: { width: number; height: number } | null = null;
let frameBytes = 0;
const frames = new FrameAssembler();
let latest: Buffer | null = null;
let encoder: ReturnType<typeof spawn> | null = null;
let startedAt = 0;
let written = 0;
let pacer: NodeJS.Timeout | null = null;
let finishing = false;
let windowClosed = false;
let captureFailed = false;
const stopFile = wgcStopFile(cfg.output);

function killChild(c: ChildProcess | null): void {
  if (c && c.exitCode === null && c.signalCode === null) {
    try {
      c.kill();
    } catch {
      /* already gone */
    }
  }
}

/** Kill every child, then exit: no grab, encoder or repaint loop outlives the
 * recorder on any path (#208). */
function exitWith(code: number): never {
  killChild(nudge);
  killChild(grab);
  killChild(encoder);
  rmSync(stopFile, { force: true });
  process.exit(code);
}

/** Cut whole frames off the buffered bytes; the newest becomes `latest`. Runs
 * from both handlers: the size line (stderr) and the frames (stdout) can
 * arrive in either order, and a static window may send nothing more. */
function drain(): void {
  if (!size || finishing) return;
  const frame = frames.take();
  if (frame) latest = frame;
  if (latest && !encoder) begin();
}

grab.stderr.on("data", (d: Buffer) => {
  grabTail = (grabTail + d.toString()).slice(-4000);
  if (size) return;
  grabErr = (grabErr + d.toString()).slice(-8000);
  size = parseRawSize(grabErr);
  if (size) {
    frameBytes = yuv420FrameBytes(size.width, size.height);
    frames.frameBytes = frameBytes;
    drain();
  }
});

grab.stdout.on("data", (chunk: Buffer) => {
  frames.push(chunk);
  drain();
});

function begin(): void {
  encoder = spawn(cfg.ffmpeg, buildWgcEncodeArgs(size!.width, size!.height, cfg), {
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  encoder.stderr?.on("data", (d: Buffer) => log(d.toString()));
  encoder.on("error", (err) => {
    log(`wgc: could not start the encoder: ${err.message}`);
    exitWith(1);
  });
  encoder.on("exit", (code) => exitWith(code !== 0 ? (code ?? 1) : windowClosed ? WGC_WINDOW_CLOSED_EXIT : captureFailed ? WGC_CAPTURE_FAILED_EXIT : 0));
  encoder.stdin?.on("error", () => {
    // The encoder went away; its exit handler reports it.
  });
  startedAt = Date.now();
  log(startBanner(startedAt));
  log(`wgc: ${size!.width}x${size!.height} at ${cfg.fps} fps`);
  const tick = () => {
    if (!latest || !encoder?.stdin?.writable) return;
    // Behind: write nothing now and keep the debt; skipping frames would make
    // the video shorter than the wall clock (#446).
    const n = framesToWrite(written, framesDue(Date.now() - startedAt, cfg.fps), encoder.stdin.writableLength ?? 0, frameBytes, MAX_QUEUED_FRAMES);
    for (let i = 0; i < n; i++) encoder.stdin.write(latest);
    written += n;
  };
  tick();
  pacer = setInterval(tick, Math.max(5, Math.floor(1000 / cfg.fps / 2)));
  if (cfg.maxDurationSec > 0) finishAfter(cfg.maxDurationSec * 1000);
}

/** setTimeout clamps delays past 2^31-1 ms to 1 ms, so a long cap is chained
 * in steps instead of firing at once (#184). */
function finishAfter(ms: number): void {
  const step = Math.min(ms, 2 ** 31 - 1);
  setTimeout(() => (ms > step ? finishAfter(ms - step) : finish()), step);
}

function finish(): void {
  if (finishing) return;
  finishing = true;
  if (pacer) clearInterval(pacer);
  killChild(nudge);
  killChild(grab);
  if (!encoder) {
    log("wgc: no frame was captured from the window");
    exitWith(1);
  }
  void payDebtAndEnd(encoder, framesDue(Date.now() - startedAt, cfg.fps));
  // encoder's exit handler ends this process with its exit code.
}

/** Write the frames still owed at the stop (the encoder fell behind, #446),
 * waiting for the pipe to drain between writes so memory stays bounded, then
 * close stdin so the encoder finalizes the file. */
async function payDebtAndEnd(enc: ChildProcess, due: number): Promise<void> {
  const stdin = enc.stdin;
  if (!stdin) return;
  const owed = Math.max(0, due - written);
  if (owed > 0 && latest) log(`wgc: the encoder fell behind; writing ${owed} held frame(s) to keep wall-clock time`);
  while (written < due && latest && stdin.writable) {
    const ok = stdin.write(latest);
    written++;
    if (!ok) await new Promise<void>((resolve) => {
      const done = () => {
        stdin.off("drain", done);
        stdin.off("close", done);
        resolve();
      };
      stdin.on("drain", done);
      stdin.on("close", done);
    });
  }
  stdin.end();
}

grab.on("exit", (code, signal) => {
  if (finishing) return;
  if (!encoder) {
    log(`wgc: capture failed: ${errorLines(grabErr) || "gfxcapture exited"}`);
    exitWith(1);
  }
  // A clean exit is the window closing: gfxcapture exits 0 then (checked
  // live). Any other end is finalized the same way, so the video is kept, but
  // the log says how it ended and why, and the recorder exits with its own
  // code so the session reads as a failure, not a closed window (#489).
  if (code === 0 && !signal) {
    log("wgc: the window closed; recording ended");
    windowClosed = true;
  } else {
    log(`wgc: the capture ended (${signal ?? `exit code ${code}`}${errorLines(grabTail) ? `: ${errorLines(grabTail)}` : ""}); recording ended`);
    captureFailed = true;
  }
  finish();
});

setTimeout(() => {
  if (!encoder && !finishing) {
    log(`wgc: the window produced no frame in ${FIRST_FRAME_TIMEOUT_MS / 1000}s`);
    finishing = true;
    exitWith(1);
  }
}, FIRST_FRAME_TIMEOUT_MS);

// A stop from another server instance, which has no stdin handle (#182).
rmSync(stopFile, { force: true });
setInterval(() => {
  if (existsSync(stopFile)) finish();
}, 250).unref();

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => exitWith(1));

process.stdin.on("data", (d: Buffer) => {
  if (d.toString().includes("q")) finish();
});
process.stdin.on("end", finish);
