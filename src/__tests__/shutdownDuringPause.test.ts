/** A shutdown while a pause is probing its segment still stops the recording (#631). */
import { describe, it, expect, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { SessionStore, type SessionRecord } from "../utils/sessions.js";
import { pauseSession } from "../utils/lifecycle.js";
import { shutdown } from "../serverLifecycle.js";
import { binaryWorks } from "../utils/ffmpeg.js";

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null; stdin: EventEmitter & { writable: boolean; write: (d: string) => void; end: () => void } };
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (d: string) => {
      if (d.startsWith("q")) setImmediate(() => { child.exitCode = 0; child.emit("exit", 0); });
    },
    end: () => { child.stdin.writable = false; },
  });
  return child;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const dir = mkdtempSync(join(tmpdir(), "sc-shutdown-pause-"));

function setup() {
  const store = new SessionStore(join(dir, `sessions-${Math.random().toString(36).slice(2)}.json`));
  store.load();
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}.mp4`);
  writeFileSync(out, "x".repeat(1000));
  const rec: SessionRecord = {
    id: `rec-${Math.random().toString(36).slice(2, 8)}`,
    target: "full",
    outputPath: out,
    fps: 30,
    quality: "standard",
    pid: null,
    status: "recording",
    startedAt: new Date().toISOString(),
    capture: { target: { kind: "full" } as never, opts: { fps: 30, quality: "standard" } as never },
    segments: { parts: [], current: { path: out, startMs: Date.now() - 5000 } },
  };
  store.create(rec);
  const child = fakeChild();
  store.attachChild(rec.id, child as unknown as ChildProcess);
  return { store, rec, child };
}

describe("shutdown during a pause's probe (#631)", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("waits for the pause and stops the recording", async () => {
    const { store, rec } = setup();
    const probeGate = deferred<number | null>();
    let probing = false;
    const pause = pauseSession(store, rec, {
      gracefulMs: 2000,
      probe: async () => {
        probing = true;
        return probeGate.promise;
      },
    });
    for (let i = 0; i < 200 && !probing; i++) await new Promise((r) => setTimeout(r, 5));
    expect(probing).toBe(true);
    const logs: string[] = [];
    const sd = shutdown("SIGTERM (test)", 0, {
      isShuttingDown: () => false,
      markShuttingDown: () => {},
      abortEditJobs: async () => 0,
      startsSettled: async () => true,
      disarmAll: () => {},
      getStore: () => store,
      ffprobe: () => "ffprobe",
      probe: async () => 5,
      exit: () => {},
      log: (t) => logs.push(t),
    });
    setTimeout(() => probeGate.resolve(3.2), 100); // ffprobe answers
    await sd;
    await pause;
    expect(logs.some((l) => /stopped 1 recording/.test(l))).toBe(true);
    // Finishing the stop needs ffmpeg (the package job runs without it).
    if (binaryWorks(process.env.FFMPEG_PATH || "ffmpeg")) expect(store.get(rec.id)?.status).toBe("stopped");
  });
});
