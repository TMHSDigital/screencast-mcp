/**
 * start_recording's armed path (#336, #349) through real Clients: consent is
 * asked once at arm time and carried to the start the trigger fires, but not
 * to any other call; a failed start is the arm's error; stopWhen stops the
 * session once its text shows. Desktop, OCR and ffmpeg are faked, so nothing
 * is captured.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import type { Monitor } from "../utils/monitors.js";
import type { WindowQuery } from "../utils/windows.js";
import type { ReadFrame } from "../utils/ocrScan.js";

const MONITORS: Monitor[] = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true }];
const DESKTOP: WindowQuery = {
  virtual: { x: 0, y: 0, w: 1920, h: 1080 },
  windows: [
    { title: "Build - Done", left: 100, top: 100, right: 900, bottom: 700, minimized: false, hwnd: 101, exe: "build.exe" },
    { title: "Notes", left: -32000, top: -32000, right: -31840, bottom: -31972, minimized: true, hwnd: 202, exe: "notes.exe" },
  ],
};

/** OCR'd text on the target, for stopWhen. */
let screenText = "";
let ocrRuns = 0;
/** The next WGC recorder spawned gets no first frame and exits (#436). */
let wgcNoFrame = false;

vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  // A capture that runs until it is sent 'q', then exits cleanly.
  spawn: (_cmd: string, argv: readonly string[] = []) => {
    const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null as number | null, stderr: new PassThrough(), kill: () => true, unref: () => {} });
    if (wgcNoFrame && argv.some((a) => /wgcRecorder/.test(String(a)))) {
      wgcNoFrame = false;
      setTimeout(() => {
        child.stderr.write("wgc: no frame was captured\n");
        child.exitCode = 1;
        child.emit("exit", 1, null);
        child.emit("close", 1, null);
      }, 5);
    }
    const stdin = new PassThrough();
    stdin.on("data", (d: Buffer) => {
      if (d.toString().startsWith("q") && child.exitCode === null) {
        setTimeout(() => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        }, 5);
      }
    });
    return Object.assign(child, { stdin });
  },
}));
// Pinning a window on top runs a PowerShell helper, which the spawn mock
// above cannot answer; no test here needs the pin itself.
vi.mock("../utils/resolveTarget.js", async (orig) => ({
  ...(await orig<typeof import("../utils/resolveTarget.js")>()),
  holdPin: async () => null,
}));
// Device names, so the arm question can name them without ffmpeg.
vi.mock("../utils/audioDevices.js", async (orig) => ({
  ...(await orig<typeof import("../utils/audioDevices.js")>()),
  resolveLoopbackDevice: async (d?: string) => d ?? "Stereo Mix (Fake Audio)",
  resolveVideoDevice: async (d?: string) => d ?? "Fake Camera",
}));
vi.mock("../utils/monitors.js", async (orig) => ({
  ...(await orig<typeof import("../utils/monitors.js")>()),
  getMonitors: async () => MONITORS,
}));
vi.mock("../utils/windows.js", async (orig) => {
  const real = await orig<typeof import("../utils/windows.js")>();
  return {
    ...real,
    getRawWindows: async () => DESKTOP,
    resolveWindowBounds: async (title: string, opts?: Parameters<typeof real.selectWindow>[2]) => real.selectWindow(DESKTOP, title, opts),
  };
});
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  probeDuration: async () => 1,
  wgcAvailable: () => true,
}));
/** The backend of each still the watchers took. */
const stillBackends: string[] = [];
vi.mock("../utils/still.js", async (orig) => ({
  ...(await orig<typeof import("../utils/still.js")>()),
  captureStill: async (_r: unknown, out: string, backend = "gdigrab") => {
    stillBackends.push(backend);
    // The pixels stand in as the text on screen, so a changed screen is a
    // changed capture (#470).
    writeFileSync(out, screenText);
  },
}));
vi.mock("../utils/ocrScan.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ocrScan.js")>()),
  readFrames: async (): Promise<ReadFrame[]> => (ocrRuns++, [
    { lines: screenText ? [{ text: screenText, x: 0, y: 0, width: 100, height: 20, words: [{ text: screenText, x: 0, y: 0, width: 100, height: 20 }] }] : [], width: 1920, height: 1080 },
  ]),
}));

const home = mkdtempSync(join(tmpdir(), "sc-arm-"));
process.env.SCREENCAST_HOME = home;

let answer: ElicitResult = { action: "accept", content: {} };
const asked: string[] = [];
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "arm-test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    asked.push(req.params.message);
    return answer;
  });
  await client.connect(b);
});
afterEach(() => {
  answer = { action: "accept", content: {} };
  asked.length = 0;
  screenText = "";
  stillBackends.length = 0;
});
afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  return {
    isError: res.isError === true,
    text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"),
    data: res.structuredContent as Record<string, unknown> | undefined,
  };
}

const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

describe("start_recording consent (#480)", () => {
  it("a WGC start that falls back to gdigrab asks for consent once", async () => {
    wgcNoFrame = true;
    const r = await call("start_recording", { target: "window:Build" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data?.backend).toBe("gdigrab");
    expect(String(r.data?.backendNote ?? "")).not.toBe("");
    expect(asked).toHaveLength(1);
    await call("stop_recording", { sessionId: r.data!.sessionId as string });
  });
});

describe("start_recording beside an existing file", () => {
  it("does not replace a webcam file or a parts folder without overwrite", async () => {
    const out = join(home, "talk.mp4");
    writeFileSync(join(home, "talk.webcam.mp4"), "their camera take");
    const cam = await call("start_recording", { target: "full", output: out, webcam: {} });
    expect(cam.isError).toBe(true);
    expect(cam.text).toContain("talk.webcam.mp4");
    mkdirSync(`${out}.parts`);
    const parts = await call("start_recording", { target: "full", output: out });
    expect(parts.isError).toBe(true);
    expect(parts.text).toContain(".parts");
    expect(asked).toEqual([]);
  });
});

describe("start_recording startWhen (#349)", () => {
  it("needs a window or text", async () => {
    const r = await call("start_recording", { target: "full", startWhen: {} });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("startWhen needs window and/or text.");
    expect(asked).toEqual([]);
  });

  it("asks once at arm time, and the start it fires is not asked again", async () => {
    const { getArm } = await import("../utils/triggers.js");
    const { getStore } = await import("../context.js");
    const r = await call("start_recording", { target: "full", startWhen: { window: "window:Build" } });
    expect(r.isError, r.text).toBe(false);
    const armId = r.data!.sessionId as string;
    expect(armId.startsWith("arm-")).toBe(true);
    expect(r.data).toMatchObject({ status: "armed", outputPath: "" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^When .*: Record the full screen/);

    await until(() => getArm(armId)?.status === "started" || getArm(armId)?.status === "failed");
    const arm = getArm(armId)!;
    expect(arm.error).toBeUndefined();
    expect(arm.status).toBe("started");
    expect(getStore().get(arm.sessionId!)?.status).toBe("recording");
    expect(asked).toHaveLength(1);

    // Stop it through the arm id; the session it made is the one stopped.
    const stopped = await call("stop_recording", { sessionId: armId });
    expect(stopped.isError, stopped.text).toBe(false);
    expect(stopped.data).toMatchObject({ sessionId: arm.sessionId, status: "stopped" });
  });

  it("names everything the start will capture, as a direct start's question does", async () => {
    answer = { action: "decline" };
    const r = await call("start_recording", {
      target: "full",
      startWhen: { window: "window:Build" },
      audio: { source: "system" },
      webcam: {},
      focus: "title",
      elements: true,
      maxDurationSec: 90,
    });
    expect(r.isError).toBe(true);
    expect(asked).toHaveLength(1);
    const q = asked[0]!;
    expect(q).toContain("for up to 90 s");
    expect(q).toContain("with system audio (Stereo Mix (Fake Audio))");
    expect(q).toContain("with the webcam (Fake Camera)");
    // focus and elements need the event log, so typing is logged too.
    expect(q).toContain("logging mouse clicks and typing");
    expect(q).toContain("with its title");
    expect(q).toContain("naming the on-screen controls you click");
  });

  it("does not carry the approval to a later plain start", async () => {
    answer = { action: "decline" };
    const r = await call("start_recording", { target: "full" });
    expect(r.isError).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("registers no arm when consent is declined", async () => {
    const { listArms } = await import("../utils/triggers.js");
    const before = listArms().length;
    answer = { action: "decline" };
    const r = await call("start_recording", { target: "full", startWhen: { window: "window:Build" } });
    expect(r.isError).toBe(true);
    expect(listArms()).toHaveLength(before);
  });

  it("a start that fails when fired is the arm's error", async () => {
    const { getArm } = await import("../utils/triggers.js");
    // wgc records one window, so a full-screen start is refused when it fires.
    const r = await call("start_recording", { target: "full", backend: "wgc", startWhen: { window: "window:Build" } });
    expect(r.isError, r.text).toBe(false);
    const armId = r.data!.sessionId as string;
    await until(() => getArm(armId)?.status === "failed");
    expect(getArm(armId)).toMatchObject({ status: "failed" });
    expect(getArm(armId)!.error).toContain("records one window");
  });
});

describe("start_recording startWhen on a minimized window (#404)", () => {
  it("arms, like an immediate start that restores the window", async () => {
    const r = await call("start_recording", { target: "window:Notes", startWhen: { window: "window:Never There", timeoutSec: 30 } });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ status: "armed" });
    const stopped = await call("stop_recording", { sessionId: r.data!.sessionId as string });
    expect(stopped.isError, stopped.text).toBe(false);
  });
});

describe("start_recording startWhen on the recorded window (#485)", () => {
  it("counts a minimized window as existing", async () => {
    const { getArm } = await import("../utils/triggers.js");
    const r = await call("start_recording", { target: "full", startWhen: { window: "window:Notes", timeoutSec: 30 } });
    expect(r.isError, r.text).toBe(false);
    const armId = r.data!.sessionId as string;
    await until(() => getArm(armId)?.status === "started" || getArm(armId)?.status === "failed");
    expect(getArm(armId)?.status).toBe("started");
    await call("stop_recording", { sessionId: armId });
  });

  it("arms when the target is the window still being waited for", async () => {
    const r = await call("start_recording", { target: "window:Error", startWhen: { window: "window:Error", timeoutSec: 30 } });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ status: "armed" });
    const stopped = await call("stop_recording", { sessionId: r.data!.sessionId as string });
    expect(stopped.isError, stopped.text).toBe(false);
  });

  it("refuses a text condition on a minimized target, which could never show it", async () => {
    const r = await call("start_recording", { target: "window:Notes", startWhen: { text: "ready", timeoutSec: 30 } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("minimized");
    expect(asked).toEqual([]);
  });

  it("reads the text through the backend the start will use (WGC for a window)", async () => {
    const { getArm } = await import("../utils/triggers.js");
    const { armBackend } = await import("../tools/startRecording.js");
    expect(armBackend({ target: "window:Build" })).toBe("wgc");
    expect(armBackend({ target: "window:Build", alwaysOnTop: true })).toBe("gdigrab");
    expect(armBackend({ target: "window:Build", replayBufferSec: 30 })).toBe("gdigrab");
    expect(armBackend({ target: "full" })).toBeUndefined();
    expect(armBackend({ target: "full", backend: "ddagrab" })).toBe("ddagrab");
    // The text never shows, so the arm only polls; each poll is one still.
    const r = await call("start_recording", { target: "window:Build", startWhen: { text: "ready", timeoutSec: 30 } });
    expect(r.isError, r.text).toBe(false);
    const armId = r.data!.sessionId as string;
    await until(() => stillBackends.length > 0);
    expect(getArm(armId)?.status).toBe("armed");
    expect(stillBackends[0]).toBe("wgc");
    await call("stop_recording", { sessionId: armId });
  });
});

describe("start_recording stopWhen (#349)", () => {
  it("stops the session once the text shows", async () => {
    const { getStore } = await import("../context.js");
    screenText = "All tests passed";
    const r = await call("start_recording", { target: "full", stopWhen: { text: "tests passed" } });
    expect(r.isError, r.text).toBe(false);
    const id = r.data!.sessionId as string;
    await until(() => getStore().get(id)?.status === "stopped");
    expect(getStore().get(id)?.status).toBe("stopped");
    expect(stillBackends).toContain("gdigrab");
  });

  it("watchers read the target with the recording's backend (#388)", async () => {
    const { textOnTarget } = await import("../tools/startRecording.js");
    screenText = "All tests passed";
    expect(await textOnTarget("window:Build", undefined, "tests passed", "wgc")).toBe(true);
    expect(await textOnTarget("window:Build", undefined, "tests passed", "gdigrab")).toBe(true);
    expect(await textOnTarget("full", undefined, "nope")).toBe(false);
    expect(stillBackends).toEqual(["wgc", "gdigrab", "gdigrab"]);
  });

  it("a watcher OCRs only when the capture changed (#470)", async () => {
    const { textWatcher } = await import("../tools/startRecording.js");
    const seen = textWatcher("full", undefined, "tests passed");
    screenText = "Running";
    ocrRuns = 0;
    expect(await seen()).toBe(false);
    expect(await seen()).toBe(false);
    expect(await seen()).toBe(false);
    expect(ocrRuns).toBe(1);
    screenText = "All tests passed";
    expect(await seen()).toBe(true);
    expect(await seen()).toBe(true);
    expect(ocrRuns).toBe(2);
  });
});
