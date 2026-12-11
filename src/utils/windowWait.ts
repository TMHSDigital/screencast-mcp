/**
 * wait_for_change mode "window" (#526): wait until a window: target exists
 * (or, with `gone`, no longer does). It only enumerates windows and captures
 * no pixels, so like list_targets it needs no consent prompt. The probe, the
 * clock and the sleep are injected so scripted sequences can test every
 * outcome.
 */
import { resolveCaptureTarget } from "./resolveTarget.js";
import { MinimizedWindowError } from "./windows.js";

/** The window a target matched: its title and handle, or that it is minimized. */
export interface FoundWindow {
  title?: string;
  hwnd?: number;
  minimized?: boolean;
}

type WindowWaitOutcome = "matched" | "timeout" | "cancelled";

export interface WindowWaitOptions {
  /** The window as it is now, or null when nothing matches. */
  probe: () => Promise<FoundWindow | null>;
  gone: boolean;
  timeoutMs: number;
  intervalMs: number;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface WindowWaitResult {
  outcome: WindowWaitOutcome;
  /** The last window seen (null when none matched at the last check). */
  window: FoundWindow | null;
  checks: number;
  startedAt: number;
}

/** The window a window: target matches now. A minimized window exists too:
 * resolving it throws only because it cannot be captured as it is (#485). */
export async function findWindow(target: string, exactTitle?: boolean): Promise<FoundWindow | null> {
  try {
    const { window: w } = await resolveCaptureTarget(target.startsWith("window:") ? target : `window:${target}`, { exactTitle });
    return w ? { title: w.matchedTitle, ...(w.hwnd !== undefined ? { hwnd: w.hwnd } : {}) } : {};
  } catch (err) {
    if (err instanceof MinimizedWindowError) return { minimized: true, ...(err.hwnd !== undefined ? { hwnd: err.hwnd } : {}) };
    return null;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function windowWaitLoop(o: WindowWaitOptions): Promise<WindowWaitResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const startedAt = now();
  let checks = 0;
  let window: FoundWindow | null = null;
  const done = async () => {
    checks++;
    window = await o.probe();
    return o.gone ? window === null : window !== null;
  };
  if (o.signal.aborted) return { outcome: "cancelled", window, checks, startedAt };
  if (await done()) return { outcome: "matched", window, checks, startedAt };
  while (now() - startedAt < o.timeoutMs) {
    await sleep(o.intervalMs);
    if (o.signal.aborted) return { outcome: "cancelled", window, checks, startedAt };
    if (await done()) return { outcome: "matched", window, checks, startedAt };
  }
  return { outcome: "timeout", window, checks, startedAt };
}
