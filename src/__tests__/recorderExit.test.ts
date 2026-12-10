/**
 * The recorder's unrequested-exit, self-end and resume failure paths (#297),
 * with fake ffmpeg children and a real (temporary) session store.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";

const spawnMock = vi.hoisted(() => vi.fn());
const joinMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), spawn: spawnMock }));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  probeDuration: async () => 12.5,
}));
vi.mock("../utils/lifecycle.js", async (orig) => ({
  ...(await orig<typeof import("../utils/lifecycle.js")>()),
  joinSegments: joinMock,
}));

import { SessionStore, type SessionRecord } from "../utils/sessions.js";
import { attachExitHandler, captureHealthWarning, resumeSession, settleCapture, type CaptureWatch } from "../utils/recorder.js";
import { partPath } from "../utils/pause.js";
import { WGC_WINDOW_CLOSED_EXIT } from "../utils/wgc.js";

type FakeChild = EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  stderr: EventEmitter;
  stdin: { writable: boolean; write: (d: string) => void; end: () => void };
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = undefined; // kill-by-pid is a no-op
  child.exitCode = null;
  child.stderr = new EventEmitter();
  child.stdin = { writable: true, write: () => {}, end: () => {} };
  return child;
}

function exit(child: FakeChild, code: number | null): void {
  child.exitCode = code;
  child.emit("exit", code);
}

const asChild = (c: FakeChild) => c as unknown as ChildProcess;
const watch = (tail = "", stats: ReturnType<CaptureWatch["stats"]> = null): CaptureWatch => ({ head: () => "", tail: () => tail, outputAt: () => null, stats: () => stats });

let dir: string;
let n = 0;
const stores: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sc-recexit-"));
  spawnMock.mockReset();
  joinMock.mockReset();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const p of stores) rmSync(p, { force: true });
  stores.length = 0;
});

function newStore(): SessionStore {
  const p = join(tmpdir(), `sc-recexit-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  stores.push(p);
  const store = new SessionStore(p);
  store.load();
  return store;
}

function recording(over: Partial<SessionRecord> = {}): SessionRecord {
  const outputPath = join(dir, `rec-${++n}.mp4`);
  writeFileSync(outputPath, "fragmented mp4 bytes");
  return {
    id: `exit-${n}-${Math.random().toString(36).slice(2, 8)}`,
    target: "region:0,0,640,480",
    outputPath,
    fps: 30,
    quality: "standard",
    pid: null,
    status: "recording",
    startedAt: new Date().toISOString(),
    backend: "gdigrab",
    capture: { target: { kind: "region", x: 0, y: 0, w: 640, h: 480 }, opts: { fps: 30 } },
    ...over,
  };
}

/** A recording with an attached child and the exit handler wired. */
function running(
  store: SessionStore,
  over: Partial<SessionRecord> = {},
  opts: { backend?: "gdigrab" | "wgc"; maxDurationSec?: number; spawnedAt?: number; tail?: string } = {},
) {
  const rec = recording(over);
  store.create(rec);
  const child = fakeChild();
  store.attachChild(rec.id, asChild(child));
  attachExitHandler(store, rec.id, asChild(child), {
    backend: opts.backend ?? "gdigrab",
    maxDurationSec: opts.maxDurationSec ?? 0,
    spawnedAt: opts.spawnedAt ?? Date.now(),
    watch: watch(opts.tail),
  });
  return { rec, child };
}

const settled = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 50))]);

describe("unrequested exits (#297)", () => {
  it("a non-zero exit while recording fails the session with the stderr tail", () => {
    const store = newStore();
    const { rec, child } = running(store, {}, { tail: "line 1\nConversion failed!" });
    exit(child, 1);
    const cur = store.get(rec.id)!;
    expect(cur).toMatchObject({ status: "failed", endReason: "crashed" });
    expect(cur.error).toMatch(/^ffmpeg exited with code 1:\n[\s\S]*Conversion failed!$/);
    expect(cur.stoppedAt).toBeDefined();
    expect(store.getChild(rec.id)).toBeUndefined();
  });

  it("a clean exit at the cap ends the session as max_duration", () => {
    const store = newStore();
    const { rec, child } = running(store, {}, { maxDurationSec: 10, spawnedAt: Date.now() - 10_000 });
    exit(child, 0);
    expect(store.get(rec.id)).toMatchObject({ status: "stopped", endReason: "max_duration" });
    expect(store.get(rec.id)?.error).toBeUndefined();
  });

  it("a session that ends on its own gets its durationSec (#344)", async () => {
    const store = newStore();
    const { rec, child } = running(store, {}, { maxDurationSec: 10, spawnedAt: Date.now() - 10_000 });
    exit(child, 0);
    for (let i = 0; i < 50 && store.get(rec.id)?.durationSec === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    expect(store.get(rec.id)).toMatchObject({ status: "stopped", endReason: "max_duration", durationSec: 12.5 });
    expect(joinMock).not.toHaveBeenCalled();
  });

  it("the window recorder's window-closed code ends the session as window_closed", () => {
    const store = newStore();
    const { rec, child } = running(store, { backend: "wgc" }, { backend: "wgc" });
    exit(child, WGC_WINDOW_CLOSED_EXIT);
    expect(store.get(rec.id)).toMatchObject({ status: "stopped", endReason: "window_closed" });
  });

  it("a wgc crash names the window recorder", () => {
    const store = newStore();
    const { rec, child } = running(store, { backend: "wgc" }, { backend: "wgc" });
    exit(child, 2);
    expect(store.get(rec.id)?.error).toMatch(/^The window recorder exited with code 2/);
  });

  it("leaves the record alone while a stop is in progress", () => {
    const store = newStore();
    const { rec, child } = running(store);
    store.beginQuit(rec.id, "stop");
    exit(child, 1);
    expect(store.get(rec.id)).toMatchObject({ status: "recording" });
    expect(store.get(rec.id)?.endReason).toBeUndefined();
    store.endQuit(rec.id);
  });

  it("ends the session on exit, but not on a pause's exit", async () => {
    const store = newStore();
    const a = running(store);
    exit(a.child, 0);
    expect(await settled(store.sessionEnded(a.rec.id))).toBe(true);

    const b = running(store);
    store.beginQuit(b.rec.id, "pause");
    exit(b.child, 0);
    expect(await settled(store.sessionEnded(b.rec.id))).toBe(false);
    store.endQuit(b.rec.id);
  });

  it("resolves sessionEnded once the capture really ends, and for a late waiter", async () => {
    const store = newStore();
    const ended = store.sessionEnded("rec-x");
    expect(await settled(ended)).toBe(false);
    store.endSession("rec-x");
    expect(await settled(ended)).toBe(true);
    expect(await settled(store.sessionEnded("rec-x"))).toBe(true);
    // Per store (#483): another store's session of the same id has not ended.
    expect(await settled(newStore().sessionEnded("rec-x"))).toBe(false);
  });
});

describe("self-end of a segmented recording (#297)", () => {
  const segmented = (rec: () => SessionRecord) => {
    const base = rec();
    return { segments: { parts: [{ path: base.outputPath, startMs: 1, durationSec: 3 }], current: { path: partPath(base.outputPath, 1), startMs: Date.now() } } };
  };

  it("joins the segments and records the final duration", async () => {
    const store = newStore();
    joinMock.mockResolvedValue({ patch: { segments: { parts: [] } }, count: 2 });
    const { rec, child } = running(store, segmented(() => recording()), { maxDurationSec: 5, spawnedAt: Date.now() - 5000 });
    exit(child, 0);
    await vi.waitFor(() => expect(store.get(rec.id)?.durationSec).toBe(12.5));
    expect(joinMock).toHaveBeenCalledTimes(1);
    expect(store.get(rec.id)).toMatchObject({ status: "stopped", endReason: "max_duration" });
  });

  it("puts a join error on the record", async () => {
    const store = newStore();
    joinMock.mockResolvedValue({ patch: {}, count: 1, error: "segment 2 could not be read" });
    const { rec, child } = running(store, segmented(() => recording()));
    exit(child, 0);
    await vi.waitFor(() => expect(store.get(rec.id)?.error).toBe("segment 2 could not be read"));
  });

  it("does not join a recording that was never paused", () => {
    const store = newStore();
    const { child } = running(store);
    exit(child, 0);
    expect(joinMock).not.toHaveBeenCalled();
  });
});

describe("settleCapture (#297)", () => {
  const BANNER = "Input #0, gdigrab, from 'desktop':\n  Duration: N/A, start: 1792936190.232363, bitrate: N/A\n";

  it("wgc: running once the start banner is printed", async () => {
    const child = fakeChild();
    let head = "";
    const w: CaptureWatch = { head: () => head, tail: () => "", outputAt: () => null, stats: () => null };
    const p = settleCapture(asChild(child), w, "wgc");
    head = BANNER;
    child.stderr.emit("data", Buffer.from(BANNER));
    await expect(p).resolves.toBe("running");
  });

  it("exited on a spawn error or an early exit", async () => {
    const a = fakeChild();
    const pa = settleCapture(asChild(a), watch(), "wgc");
    a.emit("error", new Error("ENOENT"));
    await expect(pa).resolves.toBe("exited");

    const b = fakeChild();
    const pb = settleCapture(asChild(b), watch(), "gdigrab");
    exit(b, 1);
    await expect(pb).resolves.toBe("exited");
  });
});

describe("resume failures (#297)", () => {
  function paused(store: SessionStore): SessionRecord {
    const rec = recording();
    const r: SessionRecord = { ...rec, status: "paused", segments: { parts: [{ path: rec.outputPath, startMs: Date.now() - 10_000, durationSec: 3 }] } };
    store.create(r);
    store.markPaused(r.id);
    return r;
  }

  it("a registry write failure detaches the child and removes the new part", async () => {
    const store = newStore();
    const rec = paused(store);
    const child = fakeChild();
    spawnMock.mockImplementation(() => {
      writeFileSync(partPath(rec.outputPath, 1), "partial");
      return child;
    });
    vi.spyOn(store, "update").mockImplementation(() => {
      throw new Error("disk full");
    });

    await expect(resumeSession(store, rec, "ffmpeg")).rejects.toThrow(/registry could not be written \(disk full\)/);
    expect(store.getChild(rec.id)).toBeUndefined();
    expect(existsSync(partPath(rec.outputPath, 1))).toBe(false);
    expect(existsSync(rec.outputPath)).toBe(true);
  });

  it("a record that vanished mid-resume is reported, and the capture abandoned", async () => {
    const store = newStore();
    const rec = paused(store);
    const child = fakeChild();
    spawnMock.mockImplementation(() => child);
    vi.spyOn(store, "update").mockReturnValue(undefined);

    await expect(resumeSession(store, rec, "ffmpeg")).rejects.toThrow(`No session with id "${rec.id}".`);
    expect(store.getChild(rec.id)).toBeUndefined();
  });
});

describe("capture health (#464)", () => {
  it("adds each part's frame counts to the session when its capture exits", () => {
    const store = newStore();
    const rec = recording({ status: "paused" });
    store.create(rec);
    // Two parts of a paused-and-resumed recording, each with its own capture.
    for (const stats of [{ frames: 300, dropped: 4, duplicated: 1, fps: 30 }, { frames: 150, dropped: 20, duplicated: 0, fps: 28 }]) {
      const child = fakeChild();
      store.attachChild(rec.id, asChild(child));
      attachExitHandler(store, rec.id, asChild(child), { backend: "gdigrab", maxDurationSec: 0, spawnedAt: Date.now(), watch: watch("", stats) });
      store.beginQuit(rec.id, "pause");
      exit(child, 0);
      store.endQuit(rec.id);
    }
    expect(store.get(rec.id)?.captureStats).toEqual({ frames: 450, dropped: 24, duplicated: 1 });
  });

  it("records nothing for a capture that printed no stats (the WGC recorder)", () => {
    const store = newStore();
    const { rec, child } = running(store, {}, { backend: "wgc" });
    exit(child, 0);
    expect(store.get(rec.id)?.captureStats).toBeUndefined();
  });

  it("warns, with what to change, only above 2% dropped", () => {
    expect(captureHealthWarning(undefined, 30)).toBeNull();
    expect(captureHealthWarning({ frames: 1000, dropped: 0 }, 30)).toBeNull();
    expect(captureHealthWarning({ frames: 1000, dropped: 20 }, 30)).toBeNull(); // 1.96%
    const w = captureHealthWarning({ frames: 900, dropped: 100 }, 60)!;
    expect(w).toContain("dropped 100 of 1000 frames (10.0%)");
    expect(w).toMatch(/lower fps \(now 60\).*"draft".*"ddagrab"/);
  });
});
