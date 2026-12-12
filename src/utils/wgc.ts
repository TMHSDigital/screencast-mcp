/**
 * Recording one window through Windows Graphics Capture (#113).
 *
 * FFmpeg's gfxcapture source emits a frame only when the window repaints. A
 * static window therefore produces no frames at all, so ffmpeg reading it
 * directly stalls and ignores the graceful-stop "q". Recording goes through a
 * small recorder process instead (src/wgcRecorder.ts):
 *
 *   grab ffmpeg   gfxcapture (by HWND) -> raw yuv420p frames on stdout
 *   recorder      keeps the latest frame and writes it to the encoder at a
 *                 fixed rate, repeating it while the window is static
 *   encode ffmpeg raw frames on stdin -> the recording
 *
 * One RedrawWindow at start (the same repaint a window gets when uncovered)
 * produces the first frame. The recorder speaks ffmpeg's protocol to the
 * session code: "q" on stdin (or the duration cap) finalizes the file and
 * exits 0. Everything in this module is pure, except that nudgeScript reads
 * where the compiled shims are cached (outside SCREENCAST_HOME; see shimCacheDir).
 */
import { ScreencastError } from "./errors.js";
import { buildAudioInputArgs, FRAGMENTED_MP4 } from "./targets.js";
import { aacArgs } from "./encode.js";
import { addTypeCached, shimCacheDir } from "./powershell.js";
import { stopFilePath } from "./sidecars.js";

export interface WgcRecorderConfig {
  ffmpeg: string;
  hwnd: number;
  fps: number;
  /** Encoder args from resolveQuality (codec, preset, crf, pix_fmt). */
  encode: string[];
  output: string;
  /** 0 = no cap. */
  maxDurationSec: number;
  /** False leaves the cursor out of the frames (#170). */
  cursor?: boolean;
  /** A resolved dshow loopback device to record system audio from (#316). */
  audioDevice?: string;
  /** How long to wait for the window's first frame (default 10 s; tests
   * shorten it, #296). */
  firstFrameTimeoutMs?: number;
}

/** ffmpeg args that turn a window's WGC frames into raw yuv420p on stdout,
 * cropped to even dimensions for the encoder. */
export function buildWgcGrabArgs(hwnd: number, fps: number, cursor = true): string[] {
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) throw new ScreencastError("Invalid window handle.");
  return [
    "-hide_banner", "-nostats", "-loglevel", "info",
    "-f", "lavfi",
    "-i", `gfxcapture=hwnd=${hwnd}:max_framerate=${fps}${cursor ? "" : ":capture_cursor=0"},hwdownload,format=bgra,crop=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
    // Without this the end of a frame waits in ffmpeg's output buffer until the
    // next frame pushes it out, so a window that repaints once never shows it.
    "-flush_packets", "1",
    "-f", "rawvideo", "-",
  ];
}

/** The raw frame size from the grab ffmpeg's output stream line, e.g.
 * "Stream #0:0: Video: rawvideo (I420 / 0x30323449), yuv420p, 602x352, ...". */
export function parseRawSize(stderr: string): { width: number; height: number } | null {
  const out = stderr.indexOf("Output #0");
  if (out < 0) return null;
  const m = /Video: rawvideo[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(stderr.slice(out));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

export function yuv420FrameBytes(width: number, height: number): number {
  return (width * height * 3) / 2;
}

/** Cuts whole raw frames out of pipe chunks (~64 KB each). Chunks are kept in
 * a list and joined once per completed frame, so per-chunk work stays
 * O(chunk) rather than copying the partial frame on every chunk (#282). */
export class FrameAssembler {
  private parts: Buffer[] = [];
  private length = 0;
  frameBytes = 0;

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.parts.push(chunk);
    this.length += chunk.length;
  }

  /** Bytes buffered that are not yet part of a returned frame. */
  get buffered(): number {
    return this.length;
  }

  /** The newest complete frame, or null when no frame has completed since the
   * last call (or the frame size is not known yet). Older complete frames are
   * dropped; the partial tail is kept for the next call. */
  take(): Buffer | null {
    const fb = this.frameBytes;
    if (fb <= 0 || this.length < fb) return null;
    const frames = Math.floor(this.length / fb);
    const all = this.parts.length === 1 && this.parts[0] ? this.parts[0] : Buffer.concat(this.parts, this.length);
    const end = frames * fb;
    const frame = all.subarray(end - fb, end);
    const rest = this.length - end;
    // Copy the tail so it does not pin the joined buffer once the frame is replaced.
    this.parts = rest ? [Buffer.from(all.subarray(end))] : [];
    this.length = rest;
    return frame;
  }
}

/** ffmpeg args that encode raw yuv420p frames from stdin at a fixed rate,
 * fragmented like gdigrab recordings so a killed recorder still leaves a
 * playable file. */
export function buildWgcEncodeArgs(width: number, height: number, cfg: WgcRecorderConfig): string[] {
  return [
    "-hide_banner", "-nostats", "-loglevel", "error", "-y",
    "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${width}x${height}`, "-framerate", String(cfg.fps),
    "-i", "pipe:0",
    // System audio (#316) from dshow, like gdigrab captures. It opens with the
    // encoder, at the window's first frame, so both start together.
    ...(cfg.audioDevice ? [...buildAudioInputArgs({ device: cfg.audioDevice }), "-map", "0:v", "-map", "1:a"] : []),
    ...cfg.encode,
    // The recorder stops by closing stdin; a live device never ends, so the
    // output ends with the video.
    ...(cfg.audioDevice ? [...aacArgs(), "-shortest"] : []),
    ...FRAGMENTED_MP4,
    cfg.output,
  ];
}

/** Frames the output should have after `elapsedMs`: the first frame at 0, then
 * one per 1/fps second. The encoder times its rawvideo input by frame count, so
 * the recorder must write exactly this many frames (repeating the latest one
 * when the window is static) for the video to last as long as the wall clock. */
export function framesDue(elapsedMs: number, fps: number): number {
  return Math.floor((elapsedMs * fps) / 1000) + 1;
}

/** How many frames the pacer may write now: the frames still owed
 * (`due - written`), limited by the room left in the encoder's pipe. A frame
 * owed but not written is never counted as written: a rawvideo input is timed
 * by frame count, so a skipped frame would shorten the video by 1/fps (#446).
 * When the encoder is behind this returns 0, and the debt is paid (with the
 * newest frame) once the pipe drains. */
export function framesToWrite(written: number, due: number, queuedBytes: number, frameBytes: number, maxQueuedFrames: number): number {
  const owed = due - written;
  if (owed <= 0 || frameBytes <= 0) return 0;
  const room = maxQueuedFrames - Math.ceil(queuedBytes / frameBytes);
  return Math.max(0, Math.min(owed, room));
}

/** The wgc recorder's exit code when the recorded window closed (#240). */
export const WGC_WINDOW_CLOSED_EXIT = 3;

/** The wgc recorder's exit code when the capture ended some other way (a
 * device reset, the grab killed): the file is finalized, but the session is
 * a failure, not a closed window (#489). */
export const WGC_CAPTURE_FAILED_EXIT = 4;

/** A file whose appearance asks a running wgc recorder to finalize: the
 * graceful stop for an instance that holds no stdin handle to it (#182). */
export function wgcStopFile(output: string): string {
  return stopFilePath(output);
}

/** What the recorder prints when its first frame is written: the same shape as
 * ffmpeg's input banner, so parseCaptureStart aligns the input event log
 * (#118) exactly as it does for gdigrab. */
export function startBanner(epochMs: number): string {
  return `Input #0, wgc, from 'window':\n  Duration: N/A, start: ${(epochMs / 1000).toFixed(6)}, bitrate: N/A\n`;
}

/** The marker line the recorder prints when it restored the window. */
export const WGC_RESTORED_LINE = "wgc: restored minimized window";

/** The lines the wgc recorder logs when it never got a frame, and the test
 * start_recording uses to fall back to gdigrab (#436, #480): one place for
 * both, so a reworded log line cannot silently disable the fallback. */
export const WGC_NO_FRAME_LINE = "wgc: no frame was captured from the window";
export function wgcNoFirstFrameLine(timeoutSec: number): string {
  return `wgc: the window produced no frame in ${timeoutSec}s`;
}
export const WGC_NO_FRAME = /wgc: (the window produced no frame|no frame was captured)/;

/** One nudge-loop step that brings a minimized window back without focus,
 * behind every other window, and prints "restored": a minimized window
 * presents no frames, so the recording would freeze until it came back. */
const RESTORE_STEP = (hwnd: number): string =>
  `if([ScNudge]::IsIconic([IntPtr]${hwnd})){[void][ScNudge]::ShowWindow([IntPtr]${hwnd},4);[void][ScNudge]::SetWindowPos([IntPtr]${hwnd},[IntPtr]1,0,0,0,0,0x13);'restored'};`;

/** Keep a WGC capture flowing: repaint a 1x1 pixel area of the window every
 * `intervalMs` (RDW_INVALIDATE | RDW_ERASE | RDW_UPDATENOW). Measured: without
 * the erase a covered window emits no frames; one pixel is too small to flicker.
 * gfxcapture only emits frames when the window presents, and ffmpeg holds the
 * newest frame back until another arrives; without these tiny repaints the
 * first frame never comes from a static window, and its last change never
 * leaves ffmpeg. With `restore`, a minimized window is restored without focus
 * (see RESTORE_STEP). Runs in PowerShell until killed. */
export function nudgeScript(hwnd: number, intervalMs: number, parentPid?: number, restore = false): string {
  // With a parent pid it also stops once the recorder is gone, so a recorder
  // that dies without cleanup cannot leave it repainting forever (#208).
  const watch = parentPid ? `$p=Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue
` : "";
  const alive = parentPid ? ` -and $p -and !$p.HasExited` : "";
  return `${addTypeCached(NUDGE_SHIM_SRC, "ScNudge", shimCacheDir())}$r=New-Object ScNudge+RECT;$r.R=1;$r.B=1
${watch}while([ScNudge]::IsWindow([IntPtr]${hwnd})${alive}){${restore ? RESTORE_STEP(hwnd) : ""}[void][ScNudge]::RedrawWindow([IntPtr]${hwnd},[ref]$r,[IntPtr]::Zero,0x0105);Start-Sleep -Milliseconds ${intervalMs}}`;
}

/** The nudge's user32 calls, compiled once and cached (#393). */
const NUDGE_SHIM_SRC = `using System;using System.Runtime.InteropServices;
public class ScNudge{
 [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
 [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr h,ref RECT r,IntPtr g,uint f);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int cx,int cy,uint f);
}`;
