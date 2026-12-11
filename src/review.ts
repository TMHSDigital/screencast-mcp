/**
 * `screencast-mcp review <video|sessionId>` (#467): the review player for
 * people whose MCP client cannot show MCP Apps. The server runs in this
 * process as an Apps-capable client; a small host page in the browser embeds
 * the same player (ui://screencast/player) in an iframe and relays its
 * JSON-RPC to the server, exactly as an Apps host does.
 *
 * The one network listener the project has, so it is kept narrow:
 * - it binds 127.0.0.1 only, on a random port;
 * - every request needs the one-time token in its path and the exact
 *   127.0.0.1:<port> Host (no DNS rebinding through another name);
 * - a POST also needs the page's own Origin (no other site can drive it);
 * - the page may call only the four tools the player uses, and the tools
 *   apply their usual path rules;
 * - it stops when the page closes (no heartbeat for a while) or after an
 *   idle hour, and serves nothing that is not the page, the player, or a
 *   tool result.
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";

/** The tools the player calls: frames, the secret scan, notes, and export. */
export const REVIEW_TOOLS: ReadonlySet<string> = new Set(["player_frames", "find_text", "add_marker", "pipeline"]);

/** How long the page may go silent before the command ends. */
const HEARTBEAT_TIMEOUT_MS = 30_000;
/** How long the command waits for the page to open at all, and its idle cap. */
const OPEN_TIMEOUT_MS = 10 * 60_000;
const IDLE_TIMEOUT_MS = 60 * 60_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface ToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface ReviewServerOptions {
  /** Call a tool on the in-process server. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  /** The player's HTML (the ui:// resource). */
  playerHtml: string;
  /** review_recording's arguments and result, handed to the player as the tool call it shows. */
  toolInput: Record<string, unknown>;
  toolResult: ToolResult;
  /** What the player shares with the agent (notes, the export). */
  onContext?: (context: { text: string; structured?: unknown }) => void;
  heartbeatTimeoutMs?: number;
  openTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface ReviewServer {
  url: string;
  port: number;
  /** Resolves when the server has stopped, with why. */
  closed: Promise<"page closed" | "never opened" | "idle" | "stopped">;
  close: () => void;
}

const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Whether a request may be served: 404 for a wrong token or path, 403 for a
 * wrong Host or (on a POST) Origin, null when it is fine. Pure.
 */
export function reviewRequestError(
  req: { method?: string; url?: string; host?: string; origin?: string },
  expect: { port: number; token: string },
): 403 | 404 | 405 | null {
  if (req.host !== `127.0.0.1:${expect.port}`) return 403;
  const m = /^\/([0-9a-f]+)\/([a-z]*)$/.exec((req.url ?? "").split("?")[0] ?? "");
  if (!m || !sameToken(m[1]!, expect.token)) return 404;
  if (req.method === "POST") {
    if (req.origin !== `http://127.0.0.1:${expect.port}`) return 403;
  } else if (req.method !== "GET") return 405;
  return null;
}

/** The host page: the player in an iframe, and the relay to the server. */
export function hostPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review: screencast-mcp</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; background: Canvas; color: CanvasText; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: 0.6rem 1rem; border-bottom: 1px solid color-mix(in srgb, CanvasText 15%, transparent); font-size: 0.9rem; }
  header b { font-weight: 600; }
  iframe { display: block; width: 100%; border: 0; min-height: 70vh; }
  #shared { margin: 1rem; padding: 0.8rem 1rem; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 6px; white-space: pre-wrap; font-size: 0.9rem; }
  #shared:empty { display: none; }
</style>
</head>
<body>
<header><span><b>screencast-mcp review</b>: notes and exports are printed in the terminal when you close this tab.</span></header>
<iframe id="player" src="player" title="Review player"></iframe>
<div id="shared" aria-live="polite"></div>
<script>
(() => {
  const frame = document.getElementById("player");
  const shared = document.getElementById("shared");
  const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const reply = (msg) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  let started = null;
  window.addEventListener("message", async (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0" || !m.method) return;
    try {
      if (m.method === "ui/initialize") {
        const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
        reply({ id: m.id, result: { protocolVersion: m.params && m.params.protocolVersion, hostInfo: { name: "screencast-mcp review", version: "1" }, hostCapabilities: {}, hostContext: { theme: dark ? "dark" : "light" } } });
      } else if (m.method === "ui/notifications/initialized") {
        started = started || (await (await fetch("start")).json());
        reply({ method: "ui/notifications/tool-input", params: { arguments: started.input } });
        reply({ method: "ui/notifications/tool-result", params: started.result });
      } else if (m.method === "ui/notifications/size-changed") {
        const h = m.params && m.params.height;
        if (h > 0) frame.style.height = Math.ceil(h) + "px";
      } else if (m.method === "tools/call") {
        const res = await post("call", m.params || {});
        const body = await res.json();
        if (res.ok) reply({ id: m.id, result: body });
        else reply({ id: m.id, error: { code: -32000, message: body.error || "The call was refused." } });
      } else if (m.method === "ui/update-model-context") {
        const text = ((m.params && m.params.content) || []).filter((c) => c.type === "text").map((c) => c.text).join("\\n");
        shared.textContent = text ? "Shared with your agent (also printed in the terminal):\\n" + text : "";
        await post("context", { text, structured: m.params && m.params.structuredContent });
        reply({ id: m.id, result: {} });
      } else if (m.id !== undefined) {
        reply({ id: m.id, error: { code: -32601, message: "Unsupported: " + m.method } });
      }
    } catch (err) {
      if (m.id !== undefined) reply({ id: m.id, error: { code: -32000, message: String(err && err.message || err) } });
    }
  });
  // The command ends when this page has been gone for a while.
  const beat = () => post("ping", {}).catch(() => {});
  beat();
  setInterval(beat, 5000);
})();
</script>
</body>
</html>`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};

/** Start the loopback server. Resolves once it listens. */
export function startReviewServer(opts: ReviewServerOptions): Promise<ReviewServer> {
  const token = randomBytes(24).toString("hex");
  let port = 0;
  let lastBeat = 0;
  let lastActivity = Date.now();
  let finish: (why: "page closed" | "never opened" | "idle" | "stopped") => void = () => {};
  const closed = new Promise<"page closed" | "never opened" | "idle" | "stopped">((r) => (finish = r));

  const send = (res: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...HEADERS, "content-type": type, ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json");

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const refused = reviewRequestError({ method: req.method, url: req.url, host: req.headers.host, origin: req.headers.origin }, { port, token });
    if (refused) return send(res, refused, "", "text/plain");
    const route = /^\/[0-9a-f]+\/([a-z]*)$/.exec((req.url ?? "").split("?")[0] ?? "")?.[1] ?? "";
    // The page's heartbeat says it is open, not that anyone is using it, so
    // it does not hold off the idle stop (#532).
    if (route !== "ping") lastActivity = Date.now();
    try {
      if (req.method === "GET" && route === "") {
        return send(res, 200, hostPage(), "text/html; charset=utf-8", {
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'",
        });
      }
      if (req.method === "GET" && route === "player") {
        return send(res, 200, opts.playerHtml, "text/html; charset=utf-8", {
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; frame-ancestors 'self'",
        });
      }
      if (req.method === "GET" && route === "start") return json(res, 200, { input: opts.toolInput, result: opts.toolResult });
      if (req.method !== "POST") return send(res, 404, "", "text/plain");
      if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return json(res, 415, { error: "JSON only." });
      const body = JSON.parse((await readBody(req)) || "{}") as { name?: unknown; arguments?: unknown; text?: unknown; structured?: unknown };
      if (route === "ping") {
        lastBeat = Date.now();
        return json(res, 200, {});
      }
      if (route === "context") {
        opts.onContext?.({ text: typeof body.text === "string" ? body.text : "", structured: body.structured });
        return json(res, 200, {});
      }
      if (route === "call") {
        const name = typeof body.name === "string" ? body.name : "";
        if (!REVIEW_TOOLS.has(name)) return json(res, 403, { error: `The review page cannot call ${name || "that"}.` });
        const args = body.arguments && typeof body.arguments === "object" ? (body.arguments as Record<string, unknown>) : {};
        return json(res, 200, await opts.callTool(name, args));
      }
      return send(res, 404, "", "text/plain");
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const server = createHttpServer((req, res) => void handle(req, res));

  const started = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    if (lastBeat > 0 && now - lastBeat > (opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS)) stop("page closed");
    else if (lastBeat === 0 && now - started > (opts.openTimeoutMs ?? OPEN_TIMEOUT_MS)) stop("never opened");
    else if (now - lastActivity > (opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS)) stop("idle");
  }, 1000);
  timer.unref?.();
  let stopped = false;
  function stop(why: "page closed" | "never opened" | "idle" | "stopped") {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    server.close(() => finish(why));
    server.closeAllConnections?.();
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}/${token}/`, port, closed, close: () => stop("stopped") });
    });
  });
}
