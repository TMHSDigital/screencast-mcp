/**
 * start_recording's unattended watchers (#484): saveWhen on a replay buffer
 * and the recording hotkeys, against a real session store. The screen (OCR),
 * the replay save, and the stop are faked; nothing is captured.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadFrame } from "../utils/ocrScan.js";
import type { SessionRecord } from "../utils/sessions.js";

/** What OCR reads on each poll, in order; the last entry repeats. */
let screens: boolean[] = [false];
const readFramesMock = vi.hoisted(() => vi.fn());
const saveReplayMock = vi.hoisted(() => vi.fn());
const stopSessionMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/ocrScan.js", async (orig) => ({ ...(await orig<typeof import("../utils/ocrScan.js")>()), readFrames: readFramesMock }));
vi.mock("../utils/still.js", async (orig) => ({ ...(await orig<typeof import("../utils/still.js")>()), captureStill: async (_r: unknown, out: string) => {
  // A new capture every poll, so the #470 gate always OCRs and screens decides.
  writeFileSync(out, String(++captures));
} }));
let captures = 0;
vi.mock("../utils/monitors.js", async (orig) => ({
  ...(await orig<typeof import("../utils/monitors.js")>()),
  getMonitors: async () => [{ index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true }],
}));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  probeDuration: async () => 1,
}));
vi.mock("../utils/replay.js", async (orig) => ({ ...(await orig<typeof import("../utils/replay.js")>()), saveReplay: saveReplayMock }));
/** What the fake perf sampler hands back at the stop. */
const perfSamples = vi.hoisted(() => ({ list: [] as Array<Record<string, number>> }));
vi.mock("../utils/perf.js", async (orig) => ({
  ...(await orig<typeof import("../utils/perf.js")>()),
  PerfSampler: class {
    start() {}
    stop() {
      return perfSamples.list;
    }
  },
}));
vi.mock("../utils/lifecycle.js", async (orig) => ({ ...(await orig<typeof import("../utils/lifecycle.js")>()), stopSession: stopSessionMock }));

const home = mkdtempSync(join(tmpdir(), "sc-watchers-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const { getStore } = await import("../context.js");
const { hotkeyHandler, trackLogs, trackPerf, watchSaveWhen } = await import("../tools/startRecording.js");
const { whenFinalized } = await import("../utils/finalizers.js");
const { endSession } = await import("../utils/pause.js");
const store = getStore();

let n = 0;
function session(over: Partial<SessionRecord> = {}): string {
  const id = `rec-w${++n}`;
  store.create({
    id,
    target: "full",
    outputPath: join(home, `${id}.mp4`),
    fps: 30,
    quality: "standard",
    pid: null,
    status: "recording",
    startedAt: new Date().toISOString(),
    videoStartMs: Date.now() - 5_000,
    replay: { dir: join(home, `${id}-ring`), bufferSec: 30, segmentSec: 2, wrap: 16 },
    ...over,
  });
  return id;
}

const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};
const settle = () => new Promise((r) => setTimeout(r, 80));

beforeEach(() => {
  screens = [false];
  readFramesMock.mockReset().mockImplementation(async (): Promise<ReadFrame[]> => {
    const on = screens.length > 1 ? screens.shift()! : screens[0]!;
    return [{ lines: on ? [{ text: "Build failed", x: 0, y: 0, width: 100, height: 20, words: [{ text: "Build", x: 0, y: 0, width: 48, height: 20 }, { text: "failed", x: 52, y: 0, width: 48, height: 20 }] }] : [], width: 1920, height: 1080 }];
  });
  saveReplayMock.mockReset().mockResolvedValue({ outputPath: "x.mp4", durationSec: 12.5 });
  stopSessionMock.mockReset().mockResolvedValue(undefined);
});

describe("saveWhen (#484)", () => {
  const when = { text: "Build failed", postRollSec: 0, lastSec: 120 };

  it("saves the buffer once the text shows: capped lastSec, a marker, an autoSaves entry", async () => {
    const id = session();
    screens = [false, true];
    watchSaveWhen(store, id, { target: "full", when, intervalMs: 5 });
    await until(() => (store.get(id)?.autoSaves?.length ?? 0) > 0);
    expect(saveReplayMock).toHaveBeenCalledTimes(1);
    // lastSec 120 is capped at the 30 s the buffer holds.
    expect(saveReplayMock.mock.calls[0]![1]).toMatchObject({ lastSec: 30, live: true });
    const rec = store.get(id)!;
    expect(rec.autoSaves).toHaveLength(1);
    expect(rec.autoSaves![0]).toMatchObject({ durationSec: 12.5 });
    expect(rec.autoSaves![0]!.outputPath).toMatch(/replay.*\.mp4$/);
    expect(rec.markers?.map((m) => m.label)).toEqual(["saveWhen: Build failed"]);
    endSession(id);
  });

  it("records a failed save as an autoSaves error and keeps recording", async () => {
    const id = session();
    saveReplayMock.mockRejectedValue(new Error("segment list unreadable"));
    screens = [true];
    watchSaveWhen(store, id, { target: "full", when, intervalMs: 5 });
    await until(() => (store.get(id)?.autoSaves?.length ?? 0) > 0);
    const rec = store.get(id)!;
    expect(rec.autoSaves![0]).toMatchObject({ error: "segment list unreadable" });
    expect(rec.autoSaves![0]!.outputPath).toBeUndefined();
    expect(rec.status).toBe("recording");
    expect(rec.markers ?? []).toEqual([]);
    endSession(id);
  });

  it("stops after maxSaves, re-arming only once the text has gone", async () => {
    const id = session();
    // Seen, gone, seen, gone, seen, gone, seen...: three sightings after the first.
    screens = [true, false, true, false, true, false, true];
    watchSaveWhen(store, id, { target: "full", when: { ...when, maxSaves: 2 }, intervalMs: 5 });
    await until(() => (store.get(id)?.autoSaves?.length ?? 0) >= 2);
    await settle();
    expect(saveReplayMock).toHaveBeenCalledTimes(2);
    expect(store.get(id)!.autoSaves).toHaveLength(2);
    endSession(id);
  });

  it("does not save while paused, or without a replay buffer", async () => {
    for (const over of [{ status: "paused" as const }, { replay: undefined }]) {
      const id = session(over);
      screens = [true];
      watchSaveWhen(store, id, { target: "full", when, intervalMs: 5 });
      await until(() => readFramesMock.mock.calls.length > 0);
      await settle();
      expect(saveReplayMock).not.toHaveBeenCalled();
      expect(store.get(id)!.autoSaves).toBeUndefined();
      endSession(id);
      readFramesMock.mockClear();
    }
  });

  it("writes nothing when the session ends during a save", async () => {
    const id = session();
    let fail!: (e: Error) => void;
    saveReplayMock.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    screens = [true];
    watchSaveWhen(store, id, { target: "full", when, intervalMs: 5 });
    await until(() => saveReplayMock.mock.calls.length > 0);
    endSession(id);
    await settle();
    fail(new Error("aborted"));
    await settle();
    expect(store.get(id)!.autoSaves).toBeUndefined();
    expect(store.get(id)!.markers ?? []).toEqual([]);
  });
});

describe("recording hotkeys (#484)", () => {
  it("marker adds a hotkey marker; stop stops the session once", () => {
    const id = session();
    const press = hotkeyHandler(store, id);
    press("marker");
    expect(store.get(id)!.markers?.map((m) => m.label)).toEqual(["hotkey"]);
    press("stop");
    expect(stopSessionMock).toHaveBeenCalledTimes(1);
    expect(stopSessionMock.mock.calls[0]![1]).toMatchObject({ id });
  });

  it("works while paused, and does nothing once the session has stopped", () => {
    const paused = session({ status: "paused", segments: { parts: [] } as unknown as SessionRecord["segments"] });
    hotkeyHandler(store, paused)("marker");
    expect(store.get(paused)!.markers?.map((m) => m.label)).toEqual(["hotkey"]);

    const stopped = session({ status: "stopped", durationSec: 10 });
    const press = hotkeyHandler(store, stopped);
    press("marker");
    press("stop");
    expect(store.get(stopped)!.markers).toBeUndefined();
    expect(stopSessionMock).not.toHaveBeenCalled();
  });
});

describe("perf and logs sidecars (#484)", () => {
  it("perf writes its samples and summary once the session ends", async () => {
    const id = session();
    const startMs = store.get(id)!.videoStartMs!;
    const output = store.get(id)!.outputPath;
    perfSamples.list = [
      { epochMs: startMs + 1000, sysCpu: 40, sysMem: 50, cpu: 95, rssMB: 100 },
      { epochMs: startMs + 2000, sysCpu: 60, sysMem: 51, cpu: 96, rssMB: 120 },
      { epochMs: startMs + 3000, sysCpu: 30, sysMem: 52, cpu: 97, rssMB: 130 },
    ];
    trackPerf(store, id, { output, startMs, window: { pid: 4242, exe: "app.exe" } as never });
    const path = store.get(id)!.perf!.path;
    expect(store.get(id)!.perf).toEqual({ path });
    endSession(id);
    await whenFinalized(id);
    const lines = readFileSync(path, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as { t: number; cpu: number });
    expect(lines.map((l) => l.t)).toEqual([1, 2, 3]);
    expect(store.get(id)!.perf!.summary).toMatchObject({ samples: 3, peakSysCpu: 60, peakCpu: 97, peakRssMB: 130, rssGrowthMB: 30, process: { pid: 4242, exe: "app.exe" } });
  });

  it("logs writes the followed lines with counts once the session ends", async () => {
    const id = session();
    const startMs = store.get(id)!.videoStartMs!;
    let followed = false;
    const tailer = {
      follow: () => {
        followed = true;
      },
      stop: async () => [
        { epochMs: startMs + 500, source: "app", line: "ready" },
        { epochMs: startMs + 1500, source: "app", line: "ERROR: lost connection" },
      ],
    };
    trackLogs(store, id, { tailer, logs: [{ path: "C:/logs/app.log", label: "app" }, { path: "C:/logs/worker.log" }], output: store.get(id)!.outputPath, startMs });
    expect(followed).toBe(true);
    expect(store.get(id)!.logs).toMatchObject({ sources: ["app", "worker.log"] });
    endSession(id);
    await whenFinalized(id);
    const rec = store.get(id)!.logs!;
    expect(rec).toMatchObject({ count: 2, errors: 1 });
    const lines = readFileSync(rec.path, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as { t: number; line: string });
    expect(lines.map((l) => [l.t, l.line])).toEqual([[0.5, "ready"], [1.5, "ERROR: lost connection"]]);
  });

  it("logs records the error when the tailer fails, and writes no file", async () => {
    const id = session();
    const tailer = { follow: () => {}, stop: async () => Promise.reject(new Error("log rotated away")) };
    trackLogs(store, id, { tailer, logs: [{ path: "C:/logs/app.log" }], output: store.get(id)!.outputPath, startMs: Date.now() });
    endSession(id);
    await whenFinalized(id);
    expect(store.get(id)!.logs).toMatchObject({ error: "log rotated away" });
    expect(store.get(id)!.logs!.count).toBeUndefined();
  });

  it("does nothing until the session ends", async () => {
    const id = session();
    perfSamples.list = [];
    trackPerf(store, id, { output: store.get(id)!.outputPath, startMs: Date.now() });
    await settle();
    expect(store.get(id)!.perf!.summary).toBeUndefined();
    endSession(id);
    await whenFinalized(id);
    expect(store.get(id)!.perf!.summary).toMatchObject({ samples: 0 });
  });
});
