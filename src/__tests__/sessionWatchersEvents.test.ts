/**
 * The event-log and restore watchers of a session (#548), against a real
 * session store with fake child processes: trackEventLog converts the raw
 * log when the session ends (pauses cut from the clock), records a failure
 * instead of throwing, does nothing without a frame, and for a replay only
 * stops the logger; markRestores stamps a marker per restore line, across
 * chunk boundaries, and survives an ended session.
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { SessionRecord } from "../utils/sessions.js";
import { WGC_RESTORED_LINE } from "../utils/wgc.js";

const home = mkdtempSync(join(tmpdir(), "sc-watch-ev-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const { getStore } = await import("../context.js");
const { markRestores, trackEventLog } = await import("../utils/sessionWatchers.js");
const store = getStore();
const frame = { x: 0, y: 0, w: 640, h: 360 };

let n = 0;
function session(over: Partial<SessionRecord> = {}): string {
  const id = `ev-w${++n}`;
  store.create({ id, target: "full", outputPath: join(home, `${id}.mp4`), fps: 30, quality: "standard", pid: null, status: "recording", startedAt: new Date().toISOString(), ...over });
  return id;
}

/** A child process that has already exited, so stopping it is immediate. */
const exited = () => ({ exitCode: 0, signalCode: null }) as unknown as ChildProcess;
/** A running child that exits when killed. */
function running() {
  const c = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: null; kill: ReturnType<typeof vi.fn>; stderr: EventEmitter };
  c.exitCode = null;
  c.signalCode = null;
  c.stderr = new EventEmitter();
  c.kill = vi.fn(() => {
    c.exitCode = 1;
    c.emit("exit");
    return true;
  });
  return c;
}

function paths(id: string, lines: string[]) {
  const p = { raw: join(home, `${id}.events.raw`), jsonl: join(home, `${id}.events.jsonl`) };
  writeFileSync(p.raw, lines.join("\n") + "\n");
  return p;
}

describe("trackEventLog (#548)", () => {
  it("converts the raw log when the session ends and records the count", async () => {
    const id = session();
    const evPaths = paths(id, ["1500,down,10,10,left", "1600,up,10,10,left"]);
    trackEventLog(store, id, { logger: exited(), evPaths, keyMode: "masked", startMs: 1000, frame, replay: undefined, child: exited() });
    store.endSession(id);
    await store.whenFinalized(id);
    expect(store.get(id)!.events).toMatchObject({ path: evPaths.jsonl, keys: "masked", count: 2 });
    expect(existsSync(evPaths.jsonl)).toBe(true);
  });

  it("cuts a pause out of the clock", async () => {
    const id = session({ segments: { parts: [{ path: "p1.mp4", startMs: 1000, durationSec: 2 }, { path: "p2.mp4", startMs: 5000, durationSec: 2 }] } as never });
    const evPaths = paths(id, ["2000,down,1,1,left", "4000,down,1,1,left", "5500,down,1,1,left"]);
    trackEventLog(store, id, { logger: exited(), evPaths, keyMode: "masked", startMs: 1000, frame, replay: undefined, child: exited() });
    store.endSession(id);
    await store.whenFinalized(id);
    const ts = readFileSync(evPaths.jsonl, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { t: number }).t);
    expect(ts).toEqual([1, 2.5]);
  });

  it("records a failed conversion on the session instead of throwing", async () => {
    const id = session();
    const evPaths = { raw: join(home, "missing-dir", "x.raw"), jsonl: join(home, "missing-dir", "x.events.jsonl") };
    trackEventLog(store, id, { logger: exited(), evPaths, keyMode: "shortcuts", startMs: 1000, frame, replay: undefined, child: exited() });
    store.endSession(id);
    await store.whenFinalized(id);
    expect(store.get(id)!.events).toMatchObject({ path: evPaths.jsonl, keys: "shortcuts" });
    expect(store.get(id)!.events!.error).toBeTruthy();
  });

  it("does nothing without a capture frame", async () => {
    const id = session();
    trackEventLog(store, id, { logger: exited(), evPaths: paths(id, []), keyMode: "masked", startMs: 1000, frame: null, replay: undefined, child: exited() });
    store.endSession(id);
    await store.whenFinalized(id);
    expect(store.get(id)!.events).toBeUndefined();
  });

  it("for a replay, stops the logger when the recorder exits and leaves the raw log", async () => {
    const id = session();
    const evPaths = paths(id, ["1500,down,10,10,left"]);
    const logger = running();
    const child = running();
    trackEventLog(store, id, { logger: logger as unknown as ChildProcess, evPaths, keyMode: "masked", startMs: 1000, frame, replay: {}, child: child as unknown as ChildProcess });
    expect(logger.kill).not.toHaveBeenCalled();
    child.emit("exit");
    store.endSession(id);
    await store.whenFinalized(id);
    expect(logger.kill).toHaveBeenCalled();
    expect(existsSync(evPaths.raw)).toBe(true);
    expect(existsSync(evPaths.jsonl)).toBe(false);
  });
});

describe("markRestores (#548)", () => {
  const markers = (id: string) => (store.get(id)!.markers ?? []).map((m) => m.label);

  it("stamps a marker per restore line, also when a line spans two chunks", () => {
    const id = session({ videoStartMs: Date.now() - 1000 });
    const child = running();
    markRestores(store, id, child as unknown as ChildProcess);
    child.stderr.emit("data", Buffer.from(`x\n${WGC_RESTORED_LINE}\n${WGC_RESTORED_LINE}\n`));
    expect(markers(id)).toHaveLength(2);
    const half = Math.floor(WGC_RESTORED_LINE.length / 2);
    child.stderr.emit("data", Buffer.from(WGC_RESTORED_LINE.slice(0, half)));
    child.stderr.emit("data", Buffer.from(`${WGC_RESTORED_LINE.slice(half)}\n`));
    expect(markers(id)).toHaveLength(3);
    expect(markers(id)[0]).toBe("Window restored from minimized");
  });

  it("does not throw once the session is gone", () => {
    const id = session({ videoStartMs: Date.now() });
    const child = running();
    markRestores(store, id, child as unknown as ChildProcess);
    store.remove([id]);
    expect(() => child.stderr.emit("data", Buffer.from(`${WGC_RESTORED_LINE}\n`))).not.toThrow();
  });
});
