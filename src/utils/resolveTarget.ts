/**
 * Shared capture-target resolution for screenshot and start_recording.
 *
 * This is the one place that turns a raw target spec into the concrete
 * (target, monitors) pair the gdigrab argument builders consume, so both the
 * still and the recording paths get identical behaviour:
 *   - monitor:<i> -> its pixel bounds (queried live)
 *   - window:<title> -> the on-screen RECTANGLE the window occupies, captured
 *     via the proven region path (NOT gdigrab title=, which grabs a blank
 *     surface for GPU-composited windows). The rect is resolved once, here.
 *   - region -> validated against the live desktop, then passed through.
 *   - full -> passed through, with the live monitor list so callers can size
 *     the virtual desktop (#180).
 */
import { parseTarget, validateRegionOnDesktop, type Target } from "./targets.js";
import { getMonitors, type Monitor } from "./monitors.js";
import { getRawWindows, MinimizedWindowError, resolveWindowBounds, selectWindow, type WindowBounds } from "./windows.js";
import { wgcAvailable } from "./ffmpeg.js";
import { confirmCapture, describeTarget, type GrantScope } from "./consent.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CaptureBackend } from "./sessions.js";
import { chooseBackend, isOccluded, minimizeWindow, pinWindow, restoreWindow, type CaptureMode, type WindowPin } from "./windowControl.js";

export interface ResolvedTarget {
  target: Target;
  monitors: Monitor[];
  /** Present only when the raw spec was a window: surfaced for the result. */
  window?: WindowBounds;
}

interface ResolveOptions {
  /** For window: targets, refuse the substring fallback (#89). */
  exactTitle?: boolean;
  /** The capture backend: "wgc" may pick a cloaked window, gdigrab may not (#227). */
  backend?: CaptureBackend;
}

/** Resolve a raw target spec into builder-ready (target, monitors). */
export async function resolveCaptureTarget(
  spec: string,
  opts: ResolveOptions = {},
): Promise<ResolvedTarget> {
  const parsed = parseTarget(spec);
  if (parsed.kind === "window") {
    const w = await resolveWindowBounds(parsed.title, {
      exactOnly: opts.exactTitle,
      allowCloaked: opts.backend === "wgc",
    });
    return {
      target: { kind: "region", x: w.x, y: w.y, w: w.width, h: w.height },
      monitors: [],
      window: w,
    };
  }
  if (parsed.kind === "monitor") {
    return { target: parsed, monitors: await getMonitors() };
  }
  if (parsed.kind === "region") {
    // A window resolves to a region already clamped to the desktop; a raw
    // region does not, so validate it against the live desktop bounds before
    // gdigrab fails cryptically on an off-desktop rectangle.
    validateRegionOnDesktop(parsed, await getMonitors());
    return { target: parsed, monitors: [] };
  }
  return { target: parsed, monitors: await getMonitors() };
}

interface PrepareOptions {
  exactTitle?: boolean;
  /** The backend the caller named; unset lets a window target choose. */
  backend?: CaptureBackend;
  /** true keeps the window on top for the capture; false never pins. */
  alwaysOnTop?: boolean;
  mode: CaptureMode;
  /** False when an option rules WGC out (a replay buffer, a webcam). */
  wgcCompatible?: boolean;
  signal?: AbortSignal;
  /** Called before a minimized window target is restored, with the window:
   * ask consent here, so a declined capture changes nothing (#387). */
  beforeRestore?: (window: { matchedTitle: string; hwnd: number }) => Promise<void>;
}

export interface PreparedCapture {
  resolved: ResolvedTarget;
  backend: CaptureBackend;
  /** The window should be pinned on top while capturing: call holdPin. */
  pin: boolean;
  /** The window was minimized and has been restored without focus. */
  restored: boolean;
  /** Why the backend was chosen automatically, for the result. */
  note?: string;
}

/**
 * Resolve a capture target and decide how to capture it. For a window
 * target: a minimized window is restored without taking focus (behind the
 * others), the backend is chosen (WGC so other windows can cover it, else the
 * screen with the window pinned on top), and the result says what happened.
 * Other targets resolve exactly as resolveCaptureTarget does.
 */
export async function prepareCapture(spec: string, opts: PrepareOptions): Promise<PreparedCapture> {
  const parsed = parseTarget(spec);
  if (parsed.kind !== "window") {
    const resolved = await resolveCaptureTarget(spec, { exactTitle: opts.exactTitle, backend: opts.backend });
    return { resolved, backend: opts.backend ?? "gdigrab", pin: false, restored: false };
  }
  const canWgc = wgcAvailable();
  const autoWgc = !opts.backend && canWgc && opts.wgcCompatible !== false && opts.alwaysOnTop !== true;
  const select = { exactOnly: opts.exactTitle, allowCloaked: opts.backend === "wgc" || autoWgc };
  let query = await getRawWindows();
  let restored = false;
  let window: WindowBounds;
  try {
    window = selectWindow(query, parsed.title, select);
  } catch (err) {
    if (!(err instanceof MinimizedWindowError) || err.hwnd === undefined) throw err;
    // Consent comes before the desktop changes (#387): a declined capture
    // leaves the window minimized.
    const hwnd = err.hwnd;
    await opts.beforeRestore?.({ matchedTitle: query.windows.find((w) => w.hwnd === hwnd)?.title ?? parsed.title, hwnd });
    try {
      restored = await restoreWindow(err.hwnd, opts.signal);
    } catch {
      // No way to restore it here (no PowerShell, or the window refused):
      // report the window as minimized, as before.
      throw err;
    }
    query = await getRawWindows();
    // Restored behind everything, it may no longer be the topmost match, and
    // another minimized match may now be above it (#404): fall back to the
    // window just restored.
    let again: WindowBounds | null = null;
    try {
      again = selectWindow(query, parsed.title, select);
    } catch (e) {
      if (!(e instanceof MinimizedWindowError)) throw e;
    }
    window = again?.hwnd === err.hwnd ? again : selectWindow(query, `hwnd=${err.hwnd}`, select);
  }
  const choice = chooseBackend({
    requested: opts.backend,
    alwaysOnTop: opts.alwaysOnTop,
    isWindow: true,
    wgcAvailable: canWgc && window.hwnd !== undefined,
    wgcCompatible: opts.wgcCompatible !== false,
    occluded: !!window.cloaked || (window.hwnd !== undefined && isOccluded(query, window.hwnd)),
    mode: opts.mode,
  });
  return {
    resolved: { target: { kind: "region", x: window.x, y: window.y, w: window.width, h: window.height }, monitors: [], window },
    backend: choice.backend,
    pin: choice.pin && window.hwnd !== undefined,
    restored,
    ...(choice.note ? { note: choice.note } : {}),
  };
}

/** Added to a consent prompt when a minimized window will be restored (#387). */
export const RESTORE_NOTE = " The window is minimized: it is restored behind your other windows for the capture, then minimized again.";

/** prepareCapture with consent asked at the right moment (#387): before a
 * minimized window is restored (saying so), else once the target resolved.
 * `prompt` builds the request from the matched window, if any. */
export async function prepareWithConsent(
  server: McpServer,
  spec: string,
  opts: PrepareOptions,
  prompt: (window?: { matchedTitle: string }) => string,
): Promise<PreparedCapture> {
  let asked = false;
  const prep = await prepareCapture(spec, {
    ...opts,
    beforeRestore: async (w) => {
      await confirmCapture(server, prompt(w) + RESTORE_NOTE, opts.signal, { key: `hwnd:${w.hwnd}`, label: describeTarget(spec, w) });
      asked = true;
    },
  });
  if (!asked) await confirmCapture(server, prompt(prep.resolved.window), opts.signal, grantScope(spec, prep.resolved));
  return prep;
}

/** What a still-capture grant is keyed on (#522): the window handle, or the
 * resolved screen rectangle; never the query, so "window:no" cannot borrow a
 * grant given to another window. A window without a handle gets none. */
export function grantScope(spec: string, resolved: ResolvedTarget): GrantScope | undefined {
  const w = resolved.window;
  if (w) return w.hwnd === undefined ? undefined : { key: `hwnd:${w.hwnd}`, label: describeTarget(spec, w) };
  const t = resolved.target;
  const key = t.kind === "region" ? `region:${t.x},${t.y},${t.w},${t.h}` : t.kind === "monitor" ? `monitor:${t.index}` : t.kind;
  return { key, label: describeTarget(spec) };
}

/** Minimize a window this capture restored, once the capture is over (#387).
 * Never throws. */
export async function minimizeRestored(prep: PreparedCapture): Promise<void> {
  const hwnd = prep.resolved.window?.hwnd;
  if (!prep.restored || hwnd === undefined) return;
  try {
    await minimizeWindow(hwnd);
  } catch (err) {
    process.stderr.write(`Could not minimize window ${hwnd} again: ${err instanceof Error ? err.message : String(err)}
`);
  }
}

/** Pin the prepared window on top when its plan says so; null otherwise. */
export async function holdPin(prep: PreparedCapture): Promise<WindowPin | null> {
  const hwnd = prep.resolved.window?.hwnd;
  return prep.pin && hwnd !== undefined ? pinWindow(hwnd) : null;
}

/** The capture-plan fields a tool result reports. Pure. */
export function captureReport(prep: PreparedCapture): Record<string, unknown> {
  return {
    ...(prep.pin ? { alwaysOnTop: true } : {}),
    ...(prep.restored ? { restoredWindow: true } : {}),
    ...(prep.note ? { captureNote: prep.note } : {}),
  };
}
