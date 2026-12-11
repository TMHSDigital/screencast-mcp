/**
 * Window control for capture: restore a minimized target without
 * taking focus, keep a target on top while a screen-pixel capture runs, and
 * pick the capture backend for a window target.
 *
 * Window targets prefer Windows Graphics Capture (WGC), which reads the
 * window's own surface: the user can keep working over it and the recording
 * stays clean. When WGC can't be used (no gfxcapture in ffmpeg, or an option
 * WGC doesn't support), the screen rectangle is captured instead and the
 * window is pinned on top (HWND_TOPMOST) for the capture, then released.
 *
 * A pin is held by a small PowerShell watcher that keeps the window on top
 * while a flag file exists and the server is alive, and releases it in a
 * `finally`. Releasing is "delete the flag file": the watcher notices, unpins
 * and exits. Flag files left by a server that died are swept at boot.
 *
 * The script builders, the occlusion test and the backend choice are pure.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeRoot } from "./paths.js";
import { isAlive } from "./processes.js";
import { addTypeCached, runPowerShell, shimCacheDir, spawnPowerShellHelper } from "./powershell.js";
import type { RawWindow, WindowQuery } from "./windows.js";
import type { CaptureBackend } from "./sessions.js";

/** The user32 calls the scripts below use. */
const SHIM_SRC = `using System;using System.Runtime.InteropServices;
public class ScWin{
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int cx,int cy,uint f);
 [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h,int i);
}`;
/** Loads ScWin, compiled once and cached (#393). */
const shim = (): string => addTypeCached(SHIM_SRC, "ScWin", shimCacheDir());

/** ShowWindow: show in the most recent size and position without activating.
 * A window minimized from maximized comes back maximized. */
const SW_SHOWNOACTIVATE = 4;
/** SetWindowPos: SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE. */
const SWP_KEEP = "0x13";

/** A PowerShell single-quoted literal. PowerShell treats U+2018 to U+201B as
 * single quotes too, so each is doubled like ' (a profile path such as
 * C:\Users\O’Brien would otherwise end the string, #533). */
function psQuote(s: string): string {
  return `'${s.replace(/['\u2018-\u201B]/g, "$&$&")}'`;
}

/** Restore a minimized window without activating it, behind every other
 * window (HWND_BOTTOM) so it does not cover what the user is doing; WGC still
 * captures it there. Prints "restored" or "normal". Pure. */
export function restoreScript(hwnd: number): string {
  return (
    shim() +
    `$h=[IntPtr]${hwnd}
if([ScWin]::IsIconic($h)){[void][ScWin]::ShowWindow($h,${SW_SHOWNOACTIVATE});[void][ScWin]::SetWindowPos($h,[IntPtr]1,0,0,0,0,${SWP_KEEP})
for($i=0;$i -lt 40 -and [ScWin]::IsIconic($h);$i++){Start-Sleep -Milliseconds 50}
Start-Sleep -Milliseconds 250;'restored'}else{'normal'}`
  );
}

/** ShowWindow: minimize without activating anything. */
const SW_SHOWMINNOACTIVE = 7;

/** Minimize a window again (without activating anything) after a capture
 * restored it (#387). Prints "minimized" or "already". Pure. */
export function minimizeScript(hwnd: number): string {
  return (
    shim() +
    `$h=[IntPtr]${hwnd}
if(-not [ScWin]::IsIconic($h)){[void][ScWin]::ShowWindow($h,${SW_SHOWMINNOACTIVE});'minimized'}else{'already'}`
  );
}

/** Keep a window on top while `flagFile` exists and `serverPid` lives,
 * restoring it (without activating) if it is minimized. Prints "pinned" once
 * it is on top, or "already" (and exits) when the window was topmost before,
 * so there is nothing to undo. Unpins in a finally. Pure. */
export function pinScript(hwnd: number, serverPid: number, flagFile: string, intervalMs = 250): string {
  return (
    shim() +
    `$h=[IntPtr]${hwnd}
if(([ScWin]::GetWindowLong($h,-20) -band 8) -ne 0){'already';exit}
$p=Get-Process -Id ${serverPid} -ErrorAction SilentlyContinue
$f=${psQuote(flagFile)}
$first=$true
try{
 while([ScWin]::IsWindow($h) -and $p -and !$p.HasExited -and (Test-Path -LiteralPath $f)){
  if([ScWin]::IsIconic($h)){[void][ScWin]::ShowWindow($h,${SW_SHOWNOACTIVATE})}
  [void][ScWin]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,${SWP_KEEP})
  if($first){Start-Sleep -Milliseconds 150;'pinned';$first=$false}
  Start-Sleep -Milliseconds ${intervalMs}
 }
}finally{if([ScWin]::IsWindow($h)){[void][ScWin]::SetWindowPos($h,[IntPtr](-2),0,0,0,0,${SWP_KEEP})}}`
  );
}

/** Drop the topmost flag from a window (the boot sweep's undo). Pure. */
export function unpinScript(hwnd: number): string {
  return shim() + `$h=[IntPtr]${hwnd}
if([ScWin]::IsWindow($h)){[void][ScWin]::SetWindowPos($h,[IntPtr](-2),0,0,0,0,${SWP_KEEP})}`;
}

/** True when another on-screen window above `hwnd` in Z-order overlaps its
 * rectangle, so a screen-pixel capture would include it. Pure. */
export function isOccluded(query: WindowQuery, hwnd: number): boolean {
  const all = Array.isArray(query.windows) ? query.windows : [];
  const i = all.findIndex((w) => w.hwnd === hwnd);
  if (i < 0) return false;
  const me = all[i]!;
  return all.slice(0, i).some((w) => !w.minimized && !w.cloaked && overlaps(w, me));
}

function overlaps(a: RawWindow, b: RawWindow): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** record: a recording, where windows may cover the target later. still: one
 * capture or a short watch, decided by what covers the window now. */
export type CaptureMode = "record" | "still";

export interface BackendChoiceInput {
  /** The backend the caller asked for, if any. */
  requested?: CaptureBackend;
  /** alwaysOnTop as passed: true forces a pin, false forbids one. */
  alwaysOnTop?: boolean;
  isWindow: boolean;
  /** ffmpeg has gfxcapture and the window has a handle. */
  wgcAvailable: boolean;
  /** No option rules WGC out (a replay buffer, a webcam). */
  wgcCompatible: boolean;
  /** Something covers the window right now (stills only consult this). */
  occluded: boolean;
  mode: CaptureMode;
}

interface BackendChoice {
  backend: CaptureBackend;
  /** Pin the window on top for the capture. */
  pin: boolean;
  /** Why the automatic choice was made, for the result. */
  note?: string;
}

/**
 * Choose the backend and whether to pin. Pure.
 *
 * - Not a window, or a backend was named: that backend; pin only on
 *   alwaysOnTop: true (and only a screen-pixel backend can benefit).
 * - Recording a window: WGC when possible, so other windows can
 *   cover it; otherwise the screen rectangle, pinned on top.
 * - A still (or a short watch) of a window: the fast screen grab when nothing
 *   covers it; when covered, WGC if possible, else the screen grab pinned.
 */
export function chooseBackend(c: BackendChoiceInput): BackendChoice {
  const forcePin = c.alwaysOnTop === true;
  const noPin = c.alwaysOnTop === false;
  if (!c.isWindow || c.requested) {
    const backend = c.requested ?? "gdigrab";
    return { backend, pin: c.isWindow && forcePin && backend !== "wgc" };
  }
  const wgcOk = c.wgcAvailable && c.wgcCompatible;
  if (forcePin) {
    return { backend: "gdigrab", pin: true, note: "alwaysOnTop: the window is kept on top and captured from the screen." };
  }
  if (c.mode === "still" && !c.occluded) return { backend: "gdigrab", pin: false };
  if (wgcOk) {
    return {
      backend: "wgc",
      pin: false,
      note: "Window captured through Windows Graphics Capture: other windows can cover it without appearing (client area only).",
    };
  }
  const why = !c.wgcAvailable ? "this ffmpeg has no gfxcapture (Windows Graphics Capture)" : "an option here needs the screen capture";
  return noPin
    ? { backend: "gdigrab", pin: false, note: `Captured from the screen (${why}); alwaysOnTop: false, so anything covering the window is captured too.` }
    : { backend: "gdigrab", pin: true, note: `Captured from the screen (${why}); the window is kept on top until the capture ends.` };
}

/** Restore `hwnd` if minimized. Resolves true when it was restored. */
export async function restoreWindow(hwnd: number, signal?: AbortSignal): Promise<boolean> {
  const out = await runPowerShell(restoreScript(hwnd), "restore window", { ...(signal ? { signal } : {}) });
  return out.trim().endsWith("restored");
}

/** Minimize a window the server restored (#387). True when it was minimized. */
export async function minimizeWindow(hwnd: number): Promise<boolean> {
  const out = await runPowerShell(minimizeScript(hwnd), "minimize window");
  return out.trim().endsWith("minimized");
}

/** Where pin flag files live: one per pinned window, named for the window
 * and the server that pinned it. */
export function pinDir(): string {
  return join(homeRoot(), "pins");
}

/** `<hwnd>-<serverPid>-<n>.pin` -> its parts, or null. Pure. */
export function parsePinFile(name: string): { hwnd: number; serverPid: number } | null {
  const m = /^(\d+)-(\d+)-[a-z0-9]+\.pin$/.exec(name);
  return m ? { hwnd: Number(m[1]), serverPid: Number(m[2]) } : null;
}

export interface WindowPin {
  /** Unpin (idempotent). The watcher drops the flag within its interval. */
  release(): void;
}

let pinSeq = 0;

/** Pin `hwnd` on top until release() (or until this server dies). Resolves
 * once the window is on top, so a capture taken next sees it in front. */
export async function pinWindow(hwnd: number, timeoutMs = 15_000): Promise<WindowPin> {
  const dir = pinDir();
  mkdirSync(dir, { recursive: true });
  const flag = join(dir, `${hwnd}-${process.pid}-${(pinSeq++).toString(36)}.pin`);
  writeFileSync(flag, "");
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    rmSync(flag, { force: true });
  };
  const child = spawnPowerShellHelper(pinScript(hwnd, process.pid, flag));
  child.unref();
  await new Promise<void>((resolve) => {
    let out = "";
    const done = (): void => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      child.stdout?.destroy();
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      if (/already/.test(out)) {
        release();
        done();
      } else if (/pinned/.test(out)) done();
    });
    child.on("error", () => {
      release();
      done();
    });
    child.on("exit", done);
  });
  return { release };
}

/** Boot sweep: unpin windows whose pinning server is gone (it died before
 * its watcher could unpin, e.g. killed with its process tree). Returns how
 * many were released. */
export async function sweepStalePins(): Promise<number> {
  let names: string[];
  try {
    names = readdirSync(pinDir());
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    const pin = parsePinFile(name);
    if (!pin || pin.serverPid === process.pid || isAlive(pin.serverPid)) continue;
    rmSync(join(pinDir(), name), { force: true });
    try {
      await runPowerShell(unpinScript(pin.hwnd), "unpin window");
      n++;
    } catch {
      /* the window may be gone */
    }
  }
  return n;
}
