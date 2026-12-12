/**
 * Capture consent (#222, #266). Every live capture (start_recording,
 * screenshot, find_text on a target, wait_for_change) first asks the user
 * through MCP elicitation, showing what will be captured. The model cannot
 * answer an elicitation, so a prompt injection cannot approve its own capture.
 *
 * SCREENCAST_CONFIRM_CAPTURE picks the mode:
 * - unset or `auto` (default): ask whenever the client supports elicitation;
 *   a client that cannot ask captures without a prompt.
 * - `1`/`true`/`yes`/`on`/`always`: ask every time, and fail closed (capture
 *   nothing) in a client that cannot ask.
 * - `0`/`false`/`no`/`off`/`never`: never ask.
 * - anything else: read as `always`, so a misspelled value asks every time
 *   instead of turning prompts off; the server warns about it at startup.
 *
 * Grants (#522): in `auto` mode a still capture (screenshot, find_text on a
 * target, wait_for_change) offers "allow once / for 5 minutes / for this
 * session" on the same form. A longer answer is remembered in memory, per
 * server connection, for that resolved target (a window handle or a screen
 * rectangle, never the model's query), so the verify loop stops asking for the
 * same window. Recordings always ask, `always` mode always asks, and grants
 * are never written to disk. Only the user answers the form, so the model
 * still cannot grant itself access.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorMessage, ScreencastError } from "./errors.js";

export const CONFIRM_CAPTURE_ENV = "SCREENCAST_CONFIRM_CAPTURE";

/** How long the user has to answer before the capture is refused. */
export const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

type ConfirmMode = "auto" | "always" | "off";

/** The consent mode from SCREENCAST_CONFIRM_CAPTURE (see the module comment).
 * Unrecognised values read as `always`. */
export function confirmCaptureMode(env: NodeJS.ProcessEnv = process.env): ConfirmMode {
  const v = (env[CONFIRM_CAPTURE_ENV] ?? "").trim().toLowerCase();
  if (v === "" || v === "auto") return "auto";
  if (["0", "false", "no", "off", "never"].includes(v)) return "off";
  return "always";
}

/** True when every confirmation is required, so a client that cannot ask is
 * refused rather than let through. */
export function confirmCaptureRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return confirmCaptureMode(env) === "always";
}

/** A capture target as the user should see it: the matched window's title
 * rather than the query that found it. */
export function describeTarget(target: string, window?: { matchedTitle: string }): string {
  if (window) return `window "${window.matchedTitle}"`;
  return target === "full" ? "the full screen (all monitors)" : target;
}

/** The choices a still capture offers (#522); "once" keeps no grant. */
export const GRANT_CHOICES = [
  { const: "once", title: "Just this once" },
  { const: "5m", title: "For 5 minutes" },
  { const: "session", title: "For this session" },
] as const;
export const GRANT_MS = 5 * 60 * 1000;

interface Grant {
  /** What the user approved, as the prompt named it. */
  label: string;
  /** Epoch ms when it ends; Infinity for the rest of the session. */
  until: number;
}

/** Live grants per server connection, keyed on the resolved target. */
const grants = new WeakMap<McpServer, Map<string, Grant>>();

/** A still capture that may reuse or create a grant: `key` identifies the
 * resolved target, `label` names it for doctor. */
export interface GrantScope {
  key: string;
  label: string;
}

function liveGrant(server: McpServer, key: string, now: number): Grant | undefined {
  const map = grants.get(server);
  const g = map?.get(key);
  if (g && g.until <= now) map?.delete(key);
  return g && g.until > now ? g : undefined;
}

/** The grants still in force for this connection, for doctor (#522). */
export function activeGrants(server: McpServer, now = Date.now()): Array<{ target: string; until: string }> {
  const map = grants.get(server);
  if (!map) return [];
  const out: Array<{ target: string; until: string }> = [];
  for (const [key, g] of map) {
    if (g.until <= now) map.delete(key);
    else out.push({ target: g.label, until: g.until === Infinity ? "end of session" : new Date(g.until).toISOString() });
  }
  return out;
}

/** Forget every grant of this connection (tests). */
export function clearGrants(server: McpServer): void {
  grants.delete(server);
}

/**
 * Ask the user to approve a capture. Resolves on approval, and without asking
 * when the mode is `off` or (in `auto`) the client cannot ask. Throws a
 * ScreencastError on decline, cancel, timeout, or (in `always`) a client that
 * cannot ask. With `grant` (still captures in `auto` mode), a live grant for
 * the same target skips the question, and the form offers a longer grant.
 */
export async function confirmCapture(server: McpServer, request: string, signal?: AbortSignal, grant?: GrantScope): Promise<void> {
  const mode = confirmCaptureMode();
  if (mode === "off") return;
  if (!server.server.getClientCapabilities()?.elicitation?.form) {
    if (mode === "auto") return;
    throw new ScreencastError(
      `Capture blocked: ${CONFIRM_CAPTURE_ENV} requires the user to confirm each capture, ` +
        "but this client does not support MCP elicitation. Nothing was captured.",
      `Use a client that supports elicitation, or set ${CONFIRM_CAPTURE_ENV}=auto to capture without confirmation in clients that cannot ask.`,
    );
  }
  const offer = mode === "auto" ? grant : undefined;
  if (offer && liveGrant(server, offer.key, Date.now())) return;
  let action: string;
  let content: Record<string, unknown> | undefined;
  try {
    ({ action, content } = await server.server.elicitInput(
      {
        message: request,
        requestedSchema: offer
          ? {
              type: "object",
              properties: {
                allow: {
                  type: "string",
                  title: "Allow still captures of this target",
                  description: "Screenshots, text search and change watching only; a recording always asks.",
                  oneOf: GRANT_CHOICES.map((c) => ({ ...c })),
                  default: "once",
                },
              },
            }
          : { type: "object", properties: {} },
      },
      { signal, timeout: CONFIRM_TIMEOUT_MS },
    ));
  } catch (err) {
    throw new ScreencastError(
      `Capture blocked: the confirmation request failed (${errorMessage(err)}). Nothing was captured.`,
    );
  }
  if (action !== "accept") {
    throw new ScreencastError(`Capture ${action === "decline" ? "declined" : "cancelled"} by the user. Nothing was captured.`);
  }
  const allow = content?.allow;
  if (offer && (allow === "5m" || allow === "session")) {
    let map = grants.get(server);
    if (!map) grants.set(server, (map = new Map()));
    map.set(offer.key, { label: offer.label, until: allow === "5m" ? Date.now() + GRANT_MS : Infinity });
  }
}
