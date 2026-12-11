/**
 * wait_for_change mode "window" (#526): the polling loop's outcomes, how a
 * window: target maps to a found window, and the handler path, which must
 * never ask for consent or capture. Window enumeration is faked, so this
 * runs anywhere.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MinimizedWindowError, NoWindowMatch } from "../utils/windows.js";
import { findWindow, windowWaitLoop, type FoundWindow } from "../utils/windowWait.js";

/** What the fake resolver does on each call, in order; the last entry repeats. */
let script: Array<"none" | "open" | "min"> = ["none"];
let resolveCalls = 0;
let lastOpts: unknown;
let consentCalls = 0;

vi.mock("../utils/resolveTarget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/resolveTarget.js")>()),
  resolveCaptureTarget: async (_spec: string, opts: unknown) => {
    lastOpts = opts;
    const step = script[Math.min(resolveCalls++, script.length - 1)];
    if (step === "none") throw new NoWindowMatch("no window");
    if (step === "min") throw new MinimizedWindowError("minimized", 99);
    return {
      target: { kind: "region", x: 0, y: 0, w: 10, h: 10 },
      monitors: [],
      window: { x: 0, y: 0, width: 10, height: 10, matchedTitle: "Save As", matchCount: 1, matchKind: "substring", candidates: ["Save As"], hwnd: 42 },
    };
  },
  prepareWithConsent: async () => {
    consentCalls++;
    throw new Error("mode window must not capture");
  },
}));
vi.mock("../utils/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
}));

const home = mkdtempSync(join(tmpdir(), "sc-winwait-"));
process.env.SCREENCAST_HOME = home;
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "winwait-test", version: "0" });
  await client.connect(b);
});
afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  script = ["none"];
  resolveCalls = 0;
  consentCalls = 0;
  lastOpts = undefined;
});

/** A fake clock that advances only when the loop sleeps. */
function clock() {
  let t = 1000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe("windowWaitLoop", () => {
  const signal = new AbortController().signal;
  const seq = (...xs: Array<FoundWindow | null>) => {
    let i = 0;
    return async () => xs[Math.min(i++, xs.length - 1)] ?? null;
  };

  it("returns at once when the window is already there", async () => {
    const r = await windowWaitLoop({ probe: seq({ title: "A" }), gone: false, timeoutMs: 5000, intervalMs: 500, signal, ...clock() });
    expect(r).toMatchObject({ outcome: "matched", window: { title: "A" }, checks: 1 });
  });

  it("polls until the window opens", async () => {
    const r = await windowWaitLoop({ probe: seq(null, null, { title: "A", hwnd: 3 }), gone: false, timeoutMs: 5000, intervalMs: 500, signal, ...clock() });
    expect(r).toMatchObject({ outcome: "matched", window: { hwnd: 3 }, checks: 3 });
  });

  it("with gone, polls until the window closes", async () => {
    const r = await windowWaitLoop({ probe: seq({ title: "A" }, null), gone: true, timeoutMs: 5000, intervalMs: 500, signal, ...clock() });
    expect(r).toMatchObject({ outcome: "matched", window: null, checks: 2 });
  });

  it("times out, counting the checks it made", async () => {
    const r = await windowWaitLoop({ probe: seq(null), gone: false, timeoutMs: 2000, intervalMs: 500, signal, ...clock() });
    expect(r.outcome).toBe("timeout");
    expect(r.checks).toBe(5); // t = 0, 500, 1000, 1500, 2000
  });

  it("stops when cancelled, before or during the wait", async () => {
    const pre = new AbortController();
    pre.abort();
    expect((await windowWaitLoop({ probe: seq(null), gone: false, timeoutMs: 2000, intervalMs: 500, signal: pre.signal, ...clock() })).outcome).toBe("cancelled");
    const mid = new AbortController();
    const c = clock();
    const r = await windowWaitLoop({
      probe: seq(null), gone: false, timeoutMs: 60_000, intervalMs: 500, signal: mid.signal, now: c.now,
      sleep: async (ms) => { await c.sleep(ms); mid.abort(); },
    });
    expect(r).toMatchObject({ outcome: "cancelled", checks: 1 });
  });
});

describe("findWindow", () => {
  it("maps a match, a minimized window, and no window", async () => {
    script = ["open", "min", "none"];
    expect(await findWindow("window:Save", true)).toEqual({ title: "Save As", hwnd: 42 });
    expect(lastOpts).toEqual({ exactTitle: true });
    expect(await findWindow("Save")).toEqual({ minimized: true, hwnd: 99 });
    expect(await findWindow("window:Save")).toBeNull();
  });
});

describe("wait_for_change mode window (#526)", () => {
  async function call(args: Record<string, unknown>) {
    const res = await client.callTool({ name: "wait_for_change", arguments: args });
    const content = res.content as Array<{ type: string; text?: string }>;
    return {
      isError: res.isError === true,
      text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"),
      images: content.filter((c) => c.type === "image").length,
      data: res.structuredContent as Record<string, unknown> | undefined,
    };
  }

  it("waits for the window to open and returns a ready hwnd target, with no consent and no image", async () => {
    script = ["none", "none", "open"];
    const r = await call({ target: "window:Save As", mode: "window", intervalMs: 100, timeoutSec: 5 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ outcome: "matched", mode: "window", regions: [], matchedWindow: "Save As", hwnd: 42, windowTarget: "window:hwnd=42" });
    expect(resolveCalls).toBe(3);
    expect(r.images).toBe(0);
    expect(consentCalls).toBe(0);
  });

  it("with gone, waits for it to close and reports no window", async () => {
    script = ["open", "none"];
    const r = await call({ target: "window:Save As", mode: "window", gone: true, intervalMs: 100 });
    expect(r.data).toMatchObject({ outcome: "matched", mode: "window", gone: true });
    expect(r.data).not.toHaveProperty("hwnd");
  });

  it("reports a minimized window as found", async () => {
    script = ["min"];
    const r = await call({ target: "window:Save As", mode: "window" });
    expect(r.data).toMatchObject({ outcome: "matched", minimized: true, windowTarget: "window:hwnd=99" });
  });

  it("times out as a result, not an error", async () => {
    const r = await call({ target: "window:Nothing", mode: "window", intervalMs: 100, timeoutSec: 0.3 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ outcome: "timeout" });
  });

  it("refuses a target that is not a window", async () => {
    const r = await call({ target: "full", mode: "window" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Mode "window" waits for a window: target');
  });
});
