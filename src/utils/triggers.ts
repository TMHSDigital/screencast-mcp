/**
 * Triggered recording (#336). start_recording { startWhen } arms a recording
 * instead of starting it: a watcher checks the conditions every few seconds
 * and starts the capture (with the same arguments) once they hold, or gives
 * up at its timeout. stopWhen ends a running recording once its text shows.
 * Arms live in this server's memory: list_sessions shows them, get_session
 * reports what one became, and stop_recording disarms one.
 *
 * The loop is pure apart from the injected checks, clock and sleep, so every
 * outcome is unit-tested without a desktop.
 */
import { createHash } from "node:crypto";
import { rand, stamp } from "./paths.js";
import { errorMessage } from "./errors.js";
import { logMessage } from "./logging.js";

interface TriggerConditions {
  /** A window: target ("window:Error", "window:exe=app.exe") that must exist. */
  window?: string;
  /** Text that must be on the recording's target (OCR). */
  text?: string;
}

/** "starting": the conditions held and the recording is being started; a
 * stop then waits for it (whenStarted) and stops the session (#342). */
type ArmStatus = "armed" | "starting" | "started" | "timeout" | "cancelled" | "failed";

export interface Arm {
  id: string;
  status: ArmStatus;
  conditions: TriggerConditions;
  target: string;
  armedAt: string;
  timeoutSec: number;
  /** The recording it started. */
  sessionId?: string;
  firedAt?: string;
  error?: string;
}

export const DEFAULT_ARM_TIMEOUT_SEC = 600;
export const MAX_ARM_TIMEOUT_SEC = 24 * 3600;
export const ARM_POLL_MS = 1500;
/** Failing checks in a row after which an arm gives up (#571). */
export const ARM_MAX_FAILURES = 3;
/** saveWhen (#356): seconds after the text shows before the clip is cut, so
 * it holds what followed; and how many clips one session saves. */
export const DEFAULT_POST_ROLL_SEC = 3;
export const MAX_POST_ROLL_SEC = 30;
export const DEFAULT_AUTO_SAVES = 5;
export const MAX_AUTO_SAVES = 50;

const arms = new Map<string, { arm: Arm; abort: AbortController; done?: Promise<void> }>();

export function isArmId(id: string): boolean {
  return id.startsWith("arm-");
}

function newArmId(): string {
  return `arm-${stamp()}-${rand(6)}`;
}

export function getArm(id: string): Arm | undefined {
  const a = arms.get(id)?.arm;
  return a ? { ...a } : undefined;
}

export function listArms(): Arm[] {
  return [...arms.values()].map((a) => ({ ...a.arm }));
}

/** Disarm a waiting arm. Returns false when it is not waiting. */
export function disarm(id: string): boolean {
  const a = arms.get(id);
  if (!a || a.arm.status !== "armed") return false;
  a.abort.abort();
  a.arm.status = "cancelled";
  return true;
}

/** The arm once any start in progress has finished (started or failed). */
export async function whenStarted(id: string): Promise<Arm | undefined> {
  await arms.get(id)?.done;
  return getArm(id);
}

/** Cancel every waiting arm (server shutdown). */
export function disarmAll(): void {
  for (const id of arms.keys()) disarm(id);
}

/** A human description of what an arm waits for. Pure. */
export function describeConditions(c: TriggerConditions): string {
  const parts = [
    ...(c.window ? [`${c.window.replace(/^window:/, "the window ")} exists`] : []),
    ...(c.text ? [`"${c.text}" is on screen`] : []),
  ];
  return parts.join(" and ");
}

interface WaitForOptions {
  /** Each check resolves true when its condition holds now. */
  checks: Array<() => Promise<boolean>>;
  timeoutMs: number;
  intervalMs: number;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called with each error a check throws and how many polls in a row have
   * failed so (#571): a check that keeps failing is not "never happened". */
  onError?: (err: unknown, inARow: number) => void;
  /** Give up with "failed" after this many failing polls in a row. */
  maxFailures?: number;
}

/** Poll until every check holds at once ("met"), the timeout passes, or the
 * signal aborts. A check that throws counts as not holding, and is reported
 * through onError; with maxFailures, that many in a row end it as "failed". */
export async function waitForConditions(o: WaitForOptions): Promise<"met" | "timeout" | "cancelled" | "failed"> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  let failing = 0;
  for (;;) {
    if (o.signal.aborted) return "cancelled";
    let all = true;
    let threw = false;
    for (const check of o.checks) {
      const ok = await check().catch((err: unknown) => {
        threw = true;
        o.onError?.(err, failing + 1);
        return false;
      });
      if (!ok) {
        all = false;
        break;
      }
    }
    failing = threw ? failing + 1 : 0;
    if (o.signal.aborted) return "cancelled";
    if (o.maxFailures !== undefined && failing >= o.maxFailures) return "failed";
    if (all) return "met";
    if (now() - started >= o.timeoutMs) return "timeout";
    await sleep(o.intervalMs);
  }
}

/**
 * Skip work on a capture that has not changed (#470). A text watcher captures
 * its target every poll; the OCR after it is what costs (a PowerShell run and
 * upscaled temp PNGs). The gate hashes each capture's bytes and, when they
 * equal the last ones evaluated, returns that result without evaluating
 * again. Exact equality, not a threshold: a few changed pixels can be the
 * text being waited for. A failed evaluation is not remembered.
 */
export function contentGate<T>(): (bytes: Uint8Array, evaluate: () => Promise<T>) => Promise<T> {
  let last: { hash: string; value: T } | undefined;
  return async (bytes, evaluate) => {
    const hash = createHash("sha1").update(bytes).digest("hex");
    if (last && last.hash === hash) return last.value;
    const value = await evaluate();
    last = { hash, value };
    return value;
  };
}

/** saveWhen's loop (#356): each time `seen` turns true, wait `postRollMs`,
 * run `act` (false ends the loop), then wait for `seen` to turn false before
 * re-arming, at most `max` times. A failed check counts as not seen. Returns
 * how many times `act` ran. */
export async function repeatOnSeen(o: {
  seen: () => Promise<boolean>;
  act: () => Promise<boolean>;
  max: number;
  postRollMs: number;
  intervalMs: number;
  signal: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  onError?: (err: unknown, inARow: number) => void;
}): Promise<number> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const wait = (check: () => Promise<boolean>) =>
    waitForConditions({ checks: [check], timeoutMs: Number.POSITIVE_INFINITY, intervalMs: o.intervalMs, signal: o.signal, sleep, onError: o.onError });
  let n = 0;
  while (n < o.max) {
    if ((await wait(o.seen)) !== "met") break;
    await sleep(o.postRollMs);
    if (o.signal.aborted) break;
    n++;
    if (!(await o.act())) break;
    if (n < o.max && (await wait(async () => !(await o.seen()))) !== "met") break;
  }
  return n;
}

/**
 * Arm a start: wait for the conditions in the background, then call `fire`.
 * Returns the arm at once.
 */
export function armStart(o: {
  conditions: TriggerConditions;
  target: string;
  timeoutSec: number;
  checks: Array<() => Promise<boolean>>;
  fire: () => Promise<string>;
  intervalMs?: number;
}): Arm {
  // Each new arm forgets the ones that ended long ago (#406).
  pruneArms();
  const arm: Arm = {
    id: newArmId(),
    status: "armed",
    conditions: o.conditions,
    target: o.target,
    armedAt: new Date().toISOString(),
    timeoutSec: o.timeoutSec,
  };
  const abort = new AbortController();
  const entry: { arm: Arm; abort: AbortController; done?: Promise<void> } = { arm, abort };
  arms.set(arm.id, entry);
  entry.done = (async () => {
    let lastError: unknown;
    const outcome = await waitForConditions({
      checks: o.checks,
      timeoutMs: o.timeoutSec * 1000,
      intervalMs: o.intervalMs ?? ARM_POLL_MS,
      signal: abort.signal,
      onError: (err) => (lastError = err),
      maxFailures: ARM_MAX_FAILURES,
    });
    if (outcome === "failed") {
      // A check that fails every time would only ever time out (#571).
      if (arm.status === "armed") {
        arm.status = "failed";
        arm.error = `The start condition could not be checked ${ARM_MAX_FAILURES} times in a row: ${errorMessage(lastError)}`;
        logMessage("warning", `Armed recording ${arm.id} gave up: ${arm.error}`, { armId: arm.id });
      }
      return;
    }
    if (outcome !== "met") {
      if (arm.status === "armed") arm.status = outcome;
      return;
    }
    if (arm.status !== "armed") return;
    arm.firedAt = new Date().toISOString();
    arm.status = "starting";
    try {
      arm.sessionId = await o.fire();
      arm.status = "started";
    } catch (err) {
      arm.status = "failed";
      arm.error = errorMessage(err);
    }
  })();
  return { ...arm };
}

/** Forget arms that ended long ago, so the map stays small. Called by each
 * new arm. */
function pruneArms(maxAgeMs = 24 * 3600_000, now = Date.now()): void {
  for (const [id, a] of arms) {
    if (a.arm.status !== "armed" && a.arm.status !== "starting" && now - Date.parse(a.arm.armedAt) > maxAgeMs) arms.delete(id);
  }
}
