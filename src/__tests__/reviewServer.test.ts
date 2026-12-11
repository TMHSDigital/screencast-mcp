// The review command's loopback server (#467): the project's one listener,
// so every rule is pinned here: the token, the exact Host, the page's own
// Origin on writes, the tool allowlist, and stopping when the page goes away.
import { describe, it, expect, afterEach } from "vitest";
import { request } from "node:http";
import { hostPage, reviewRequestError, startReviewServer, REVIEW_TOOLS, type ReviewServer } from "../review.js";

const T = "ab".repeat(24);

describe("reviewRequestError (#467)", () => {
  const ok = { method: "GET", url: `/${T}/`, host: "127.0.0.1:5000" };
  const at = { port: 5000, token: T };
  it("serves the page with the token and the exact loopback Host", () => {
    expect(reviewRequestError(ok, at)).toBeNull();
    expect(reviewRequestError({ ...ok, url: `/${T}/player` }, at)).toBeNull();
    expect(reviewRequestError({ ...ok, method: "POST", url: `/${T}/call`, origin: "http://127.0.0.1:5000" }, at)).toBeNull();
  });
  it("refuses a wrong or missing token", () => {
    expect(reviewRequestError({ ...ok, url: "/" }, at)).toBe(404);
    expect(reviewRequestError({ ...ok, url: `/${"cd".repeat(24)}/` }, at)).toBe(404);
    expect(reviewRequestError({ ...ok, url: `/${T.slice(2)}/` }, at)).toBe(404);
  });
  it("refuses another Host name, as DNS rebinding would send", () => {
    expect(reviewRequestError({ ...ok, host: "localhost:5000" }, at)).toBe(403);
    expect(reviewRequestError({ ...ok, host: "evil.example:5000" }, at)).toBe(403);
    expect(reviewRequestError({ ...ok, host: undefined }, at)).toBe(403);
  });
  it("refuses a write from another origin, or with none", () => {
    const post = { ...ok, method: "POST", url: `/${T}/call` };
    expect(reviewRequestError({ ...post, origin: "https://evil.example" }, at)).toBe(403);
    expect(reviewRequestError({ ...post, origin: "http://localhost:5000" }, at)).toBe(403);
    expect(reviewRequestError(post, at)).toBe(403);
    expect(reviewRequestError({ ...ok, method: "PUT" }, at)).toBe(405);
  });
  it("relays only the player's four tools", () => {
    expect([...REVIEW_TOOLS].sort()).toEqual(["add_marker", "find_text", "pipeline", "player_frames"]);
  });
  it("frames the player and relays its JSON-RPC", () => {
    const html = hostPage();
    expect(html).toMatch(/<iframe id="player" src="player"/);
    expect(html).toMatch(/ui\/initialize/);
    expect(html).toMatch(/tools\/call/);
  });
});

/** One HTTP request with chosen headers; resolves with status and body. */
function send(port: number, path: string, opts: { method?: string; host?: string; origin?: string; body?: unknown } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: {
          host: opts.host ?? `127.0.0.1:${port}`,
          ...(opts.origin ? { origin: opts.origin } : {}),
          ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

describe("startReviewServer (#467)", () => {
  let server: ReviewServer | undefined;
  afterEach(() => server?.close());

  const start = async (over: Partial<Parameters<typeof startReviewServer>[0]> = {}) => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const shared: Array<{ text: string }> = [];
    server = await startReviewServer({
      callTool: async (name, args) => {
        calls.push({ name, args });
        return { content: [{ type: "text", text: JSON.stringify({ ok: name }) }] };
      },
      playerHtml: "<!doctype html><title>player</title>",
      toolInput: { input: "C:/r/a.mp4" },
      toolResult: { content: [{ type: "text", text: "{}" }] },
      onContext: (c) => shared.push(c),
      ...over,
    });
    const base = new URL(server.url).pathname;
    const origin = `http://127.0.0.1:${server.port}`;
    return { calls, shared, base, origin, port: server.port };
  };

  it("listens on 127.0.0.1 with a token in the link", async () => {
    const s = await start();
    expect(server!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/$/);
    const page = await send(s.port, s.base);
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/Review: screencast-mcp/);
    expect((await send(s.port, `${s.base}player`)).body).toMatch(/<title>player<\/title>/);
    expect(JSON.parse((await send(s.port, `${s.base}start`)).body)).toEqual({ input: { input: "C:/r/a.mp4" }, result: { content: [{ type: "text", text: "{}" }] } });
    expect((await send(s.port, "/")).status).toBe(404);
    expect((await send(s.port, s.base, { host: `localhost:${s.port}` })).status).toBe(403);
  });

  it("relays an allowed tool call and refuses the rest", async () => {
    const s = await start();
    const ok = await send(s.port, `${s.base}call`, { method: "POST", origin: s.origin, body: { name: "add_marker", arguments: { input: "a.mp4", at: 1, label: "x" } } });
    expect(ok.status).toBe(200);
    expect(s.calls).toEqual([{ name: "add_marker", args: { input: "a.mp4", at: 1, label: "x" } }]);
    const denied = await send(s.port, `${s.base}call`, { method: "POST", origin: s.origin, body: { name: "delete_recording", arguments: { olderThanDays: 0, dryRun: false } } });
    expect(denied.status).toBe(403);
    const foreign = await send(s.port, `${s.base}call`, { method: "POST", origin: "https://evil.example", body: { name: "add_marker", arguments: {} } });
    expect(foreign.status).toBe(403);
    expect(s.calls).toHaveLength(1);
  });

  it("hands what the player shares to the command", async () => {
    const s = await start();
    await send(s.port, `${s.base}context`, { method: "POST", origin: s.origin, body: { text: "1 note: fix the button", structured: { notes: [] } } });
    expect(s.shared).toEqual([{ text: "1 note: fix the button", structured: { notes: [] } }]);
  });

  it("stops once the page stops checking in", async () => {
    const s = await start({ heartbeatTimeoutMs: 300 });
    await send(s.port, `${s.base}ping`, { method: "POST", origin: s.origin, body: {} });
    await expect(server!.closed).resolves.toBe("page closed");
  });

  it("stops an open page that only sends heartbeats once the idle time passes (#532)", async () => {
    const s = await start({ idleTimeoutMs: 1500 });
    let beating = true;
    const beats = (async () => {
      while (beating) {
        await send(s.port, `${s.base}ping`, { method: "POST", origin: s.origin, body: {} }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 200));
      }
    })();
    const why = await Promise.race([server!.closed, new Promise((r) => setTimeout(() => r("still running"), 5000))]);
    beating = false;
    await beats;
    expect(why).toBe("idle");
  }, 10_000);

  it("stops when the page is never opened", async () => {
    await start({ openTimeoutMs: 300 });
    await expect(server!.closed).resolves.toBe("never opened");
  });
});
