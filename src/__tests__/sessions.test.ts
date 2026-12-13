import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { segmentsPending } from "../utils/pause.js";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, existsSync, writeFileSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, utimesSync } from "node:fs";
import {
  classifyOrphan,
  isAlive,
  isForeignLiveRecording,
  foreignStopRefusal,
  isLockStale,
  LOCK_STALE_MS,
  pruneRecords,
  MAX_FINISHED_RECORDS,
  SessionStore,
  classifyUnrequestedExit,
  expectedImage,
  isOwnRecorder,
  isSameRecorder,
  tasklistHasImage,
  isSameServer,
  parseProcessInfo,
  processInfo,
  processInfoAsync,
  serverIdentity,
  breakStaleLock,
  withRegistryLock,
  type SessionRecord,
  sessionAlive,
} from "../utils/sessions.js";
import { ScreencastError } from "../utils/errors.js";
import { WGC_WINDOW_CLOSED_EXIT } from "../utils/wgc.js";

function record(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "rec-1",
    target: "full",
    outputPath: "out.mp4",
    fps: 30,
    quality: "standard",
    pid: 12345,
    status: "recording",
    startedAt: new Date().toISOString(),
    ...over,
  };
}

describe("classifyOrphan", () => {
  it("marks a still-alive recording as an orphan to reap", () => {
    expect(classifyOrphan(record(), true)).toEqual({ status: "orphaned", reaped: true });
  });
  it("marks a dead recording as simply stopped", () => {
    expect(classifyOrphan(record(), false)).toEqual({ status: "stopped", reaped: false });
  });
  it("leaves an already-finished session unchanged", () => {
    expect(classifyOrphan(record({ status: "stopped" }), true)).toEqual({
      status: "stopped",
      reaped: false,
    });
  });
});

describe("isForeignLiveRecording", () => {
  it("is true for a recording owned by a different, still-live server", () => {
    expect(isForeignLiveRecording(record({ serverPid: 999 }), 1000, true)).toBe(true);
  });
  it("is false when the owning server is dead (a genuine orphan)", () => {
    expect(isForeignLiveRecording(record({ serverPid: 999 }), 1000, false)).toBe(false);
  });
  it("is false when this process is the owner", () => {
    expect(isForeignLiveRecording(record({ serverPid: 1000 }), 1000, true)).toBe(false);
  });
  it("is false for older records with no serverPid", () => {
    expect(isForeignLiveRecording(record({ serverPid: undefined }), 1000, true)).toBe(false);
  });
  it("is false for a record that is not recording", () => {
    expect(isForeignLiveRecording(record({ serverPid: 999, status: "stopped" }), 1000, true)).toBe(false);
  });
});

describe("isAlive", () => {
  it("recognizes the current process as alive", () => {
    expect(isAlive(process.pid)).toBe(true);
  });
  it("treats invalid pids as not alive", () => {
    expect(isAlive(null)).toBe(false);
    expect(isAlive(0)).toBe(false);
    expect(isAlive(-1)).toBe(false);
  });
});

describe("pruneRecords", () => {
  it("keeps every active recording and caps finished records (newest first)", () => {
    const active = [
      record({ id: "live-1", status: "recording" }),
      record({ id: "live-2", status: "recording" }),
    ];
    const finished = Array.from({ length: MAX_FINISHED_RECORDS + 25 }, (_, i) =>
      record({
        id: `done-${i}`,
        status: "stopped",
        startedAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      }),
    );
    const pruned = pruneRecords([...finished, ...active]);
    const ids = pruned.map((r) => r.id);
    expect(ids).toContain("live-1");
    expect(ids).toContain("live-2");
    const keptFinished = pruned.filter((r) => r.status !== "recording");
    expect(keptFinished).toHaveLength(MAX_FINISHED_RECORDS);
    // Newest finished record is kept; the oldest is dropped.
    expect(ids).toContain(`done-${MAX_FINISHED_RECORDS + 24}`);
    expect(ids).not.toContain("done-0");
  });
});

describe("SessionStore", () => {
  const paths: string[] = [];
  function newPath(): string {
    const p = join(tmpdir(), `sc-sessions-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    paths.push(p);
    return p;
  }
  afterEach(() => {
    for (const p of paths) if (existsSync(p)) rmSync(p, { force: true });
    paths.length = 0;
  });

  it("creates, reads, lists, and updates sessions", () => {
    const store = new SessionStore(newPath());
    store.load();
    store.create(record({ id: "a", startedAt: "2026-01-01T00:00:00.000Z" }));
    store.create(record({ id: "b", startedAt: "2026-01-02T00:00:00.000Z" }));
    expect(store.get("a")?.id).toBe("a");
    expect(store.list().map((s) => s.id)).toEqual(["b", "a"]); // newest first
    store.update("a", { status: "stopped", durationSec: 4 });
    expect(store.get("a")?.status).toBe("stopped");
    expect(store.get("a")?.durationSec).toBe(4);
  });

  it("activeIds lists only recording sessions with an attached child", () => {
    const store = new SessionStore(newPath());
    store.load();
    store.create(record({ id: "live" }));
    store.create(record({ id: "noHandle" }));
    store.create(record({ id: "done", status: "stopped" }));
    const fake = {} as unknown as import("node:child_process").ChildProcess;
    store.attachChild("live", fake);
    store.attachChild("done", fake);
    expect(store.activeIds()).toEqual(["live"]);
    store.detachChild("live");
    expect(store.activeIds()).toEqual([]);
  });

  it("tracks stops in flight", () => {
    const store = new SessionStore(newPath());
    expect(store.isStopping("a")).toBe(false);
    store.beginQuit("a", "stop");
    expect(store.isStopping("a")).toBe(true);
    store.endQuit("a");
    expect(store.isStopping("a")).toBe(false);
  });

  it("keeps a marker another instance added before this one writes (#628)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "m" }));
    const b = new SessionStore(p);
    b.load();
    expect(b.get("m")).toBeDefined(); // B's view is read before A writes
    a.mutate("m", (cur) => ({ markers: [...(cur.markers ?? []), { t: 1, label: "A", at: "" }] }));
    b.mutate("m", (cur) => ({ markers: [...(cur.markers ?? []), { t: 2, label: "B", at: "" }] }));
    const onDisk = (JSON.parse(readFileSync(p, "utf8")) as SessionRecord[]).find((r) => r.id === "m");
    expect(onDisk?.markers?.map((m) => m.label)).toEqual(["A", "B"]);
  });

  it("does not bring back a record another instance deleted (#629)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "gone", status: "stopped" }));
    const b = new SessionStore(p);
    b.load();
    expect(b.get("gone")).toBeDefined();
    a.remove(["gone"]);
    b.tryUpdate("gone", { durationSec: 3 });
    const onDisk = JSON.parse(readFileSync(p, "utf8")) as SessionRecord[];
    expect(onDisk.some((r) => r.id === "gone")).toBe(false);
  });

  it("persists across reloads", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "x" }));
    const b = new SessionStore(p);
    b.load();
    expect(b.get("x")?.id).toBe("x");
  });

  it("merges with concurrent on-disk records instead of clobbering them", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "a" }));
    // Simulate another server instance writing its own record to the shared file.
    const onDisk = JSON.parse(readFileSync(p, "utf8")) as SessionRecord[];
    onDisk.push(record({ id: "b" }));
    writeFileSync(p, JSON.stringify(onDisk));
    // A persists again (via update); b must survive.
    a.update("a", { fps: 60 });
    const finalIds = (JSON.parse(readFileSync(p, "utf8")) as SessionRecord[]).map((r) => r.id).sort();
    expect(finalIds).toEqual(["a", "b"]);
  });

  it("does not overwrite another instance's newer record with a stale loaded copy (#55)", () => {
    const p = newPath();
    const b = new SessionStore(p);
    b.load();
    b.create(record({ id: "b-rec", status: "recording" }));
    // A boots and loads B's live recording.
    const a = new SessionStore(p);
    a.load();
    // B stops its recording after A loaded it.
    b.update("b-rec", { status: "stopped", durationSec: 9 });
    // A writes something unrelated; its stale "recording" copy must not win.
    a.create(record({ id: "a-rec" }));
    const onDisk = new Map((JSON.parse(readFileSync(p, "utf8")) as SessionRecord[]).map((r) => [r.id, r]));
    expect(onDisk.get("b-rec")?.status).toBe("stopped");
    expect(onDisk.get("b-rec")?.durationSec).toBe(9);
    expect(onDisk.get("a-rec")).toBeDefined();
    // A's in-memory view picks up B's change too.
    expect(a.get("b-rec")?.status).toBe("stopped");
  });

  it("releases its lockfile after writing, and steals a stale one (#55)", () => {
    const p = newPath();
    paths.push(`${p}.lock`);
    // A lock left by a dead process (pid 0 is never a live user process).
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 0, at: Date.now() }));
    const store = new SessionStore(p);
    store.load();
    store.create(record({ id: "x" }));
    expect(existsSync(`${p}.lock`)).toBe(false);
    expect((JSON.parse(readFileSync(p, "utf8")) as SessionRecord[]).map((r) => r.id)).toEqual(["x"]);
  });

  it("sees a session another instance started, without writing first (#235)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    const b = new SessionStore(p);
    b.load();
    b.create(record({ id: "b-rec" }));
    expect(a.get("b-rec")?.status).toBe("recording");
    expect(a.list().map((s) => s.id)).toEqual(["b-rec"]);
    b.update("b-rec", { status: "stopped", endReason: "stopped" });
    expect(a.get("b-rec")?.status).toBe("stopped");
    expect(a.list()[0]?.endReason).toBe("stopped");
  });

  it("does not let a stale update clobber fields another instance changed (#235)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "r" }));
    // B loads the live recording, then A stops it.
    const b = new SessionStore(p);
    b.load();
    a.update("r", { status: "stopped", endReason: "stopped", durationSec: 9 });
    // B, still holding its "recording" copy, records only the event log.
    const out = b.update("r", { events: { path: "e.jsonl", keys: "masked", count: 3 } });
    const onDisk = (JSON.parse(readFileSync(p, "utf8")) as SessionRecord[])[0];
    for (const rec of [onDisk, out, a.get("r")]) {
      expect(rec?.status).toBe("stopped");
      expect(rec?.endReason).toBe("stopped");
      expect(rec?.durationSec).toBe(9);
      expect(rec?.events?.count).toBe(3);
    }
  });

  it("fails a write instead of writing unlocked while the lock is busy (#235)", () => {
    const p = newPath();
    paths.push(`${p}.lock`);
    // A fresh lock held by a live process (this one).
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const store = new SessionStore(p, 200);
    store.load();
    expect(() => store.create(record({ id: "x" }))).toThrow(ScreencastError);
    expect(() => store.create(record({ id: "x" }))).toThrow(/registry is busy/);
    expect(existsSync(p)).toBe(false);
    expect(existsSync(`${p}.lock`)).toBe(true);
    expect(store.get("x")).toBeUndefined();
  });

  it("backs up a corrupt registry to .bak instead of silently discarding it", () => {
    const p = newPath();
    writeFileSync(p, "{ not json");
    const store = new SessionStore(p);
    store.load();
    expect(store.list()).toEqual([]);
    expect(existsSync(`${p}.bak`)).toBe(true);
    rmSync(`${p}.bak`, { force: true });
  });

  it("a write over a registry that turned unreadable keeps the other records (#457)", () => {
    const p = newPath();
    const store = new SessionStore(p);
    store.load();
    store.create(record({ id: "a" }));
    store.create(record({ id: "b", status: "stopped" }));
    // Corrupt: the write starts from this server's view, not from nothing.
    writeFileSync(p, "{ not json");
    store.update("b", { label: "x" });
    expect(existsSync(`${p}.bak`)).toBe(true);
    rmSync(`${p}.bak`, { force: true });
    expect(store.get("a")).toBeDefined();
    expect((JSON.parse(readFileSync(p, "utf8")) as Array<{ id: string }>).map((r) => r.id).sort()).toEqual(["a", "b"]);
    // Present but not readable now: the write fails and the change stays pending.
    rmSync(p, { force: true });
    mkdirSync(p);
    try {
      expect(() => store.update("b", { label: "y" })).toThrow(/Could not read the session registry/);
      expect(store.get("a")).toBeDefined();
      expect(store.get("b")?.label).toBe("y");
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("reaps a dead recording into a stopped state at boot", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    // A pid that is essentially never alive.
    a.create(record({ id: "dead", pid: 2_000_000_000 }));
    const b = new SessionStore(p);
    b.load();
    const reaped = b.reapOrphans();
    expect(reaped).not.toContain("dead");
    expect(b.get("dead")?.status).toBe("stopped");
  });

  it("flags a resumed recording whose segments were never joined (#345)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({
      id: "unjoined",
      pid: 2_000_000_000,
      outputPath: "C:/r/a.mp4",
      segments: { parts: [{ path: "C:/r/a.mp4", startMs: 1, durationSec: 3 }], current: { path: "C:/r/a.mp4.parts/part-001.mp4", startMs: 5 } },
    }));
    a.create(record({ id: "plain", pid: 2_000_000_000 }));
    const b = new SessionStore(p);
    b.load();
    b.reapOrphans();
    expect(b.get("unjoined")).toMatchObject({ status: "stopped", endReason: "shutdown" });
    expect(b.get("unjoined")?.error).toMatch(/segments were joined[\s\S]*part-001\.mp4/);
    // No join is coming for it: nothing reads it as still being joined (#620).
    expect(b.get("unjoined")?.segments?.abandoned).toBe(true);
    expect(segmentsPending(b.get("unjoined")?.segments)).toBe(false);
    expect(b.get("plain")?.error).toBeUndefined();
  });

  it("marks a stopped recording whose server died during its own join abandoned (#636)", () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    const parts = (out: string) => ({ parts: [{ path: out, startMs: 1, durationSec: 3 }, { path: `${out}.parts/part-001.mp4`, startMs: 5, durationSec: 2 }] });
    // The exit handler set "stopped" (cap reached) and began joining; the server then exited.
    a.create(record({ id: "selfjoin", pid: 2_000_000_000, serverPid: 2_000_000_001, status: "stopped", endReason: "max_duration", outputPath: "C:/r/b.mp4", segments: parts("C:/r/b.mp4") }));
    // This server's own join in progress is left alone.
    a.create(record({ id: "mine", pid: 2_000_000_000, serverPid: process.pid, status: "stopped", outputPath: "C:/r/c.mp4", segments: parts("C:/r/c.mp4") }));
    const b = new SessionStore(p);
    b.load();
    expect(b.liveIds().has("selfjoin")).toBe(false);
    b.reapOrphans({ ids: b.liveIds() });
    expect(segmentsPending(b.get("selfjoin")?.segments)).toBe(false);
    expect(b.get("selfjoin")?.error).toMatch(/exited while joining[\s\S]*part-001\.mp4/);
    expect(segmentsPending(b.get("mine")?.segments)).toBe(true);
  });

  it("boot reaping touches only the records that existed at boot (#358)", async () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    a.create(record({ id: "boot", pid: 2_000_000_000 }));
    const b = new SessionStore(p);
    b.load();
    const ids = b.liveIds();
    expect([...ids]).toEqual(["boot"]);
    // Started after the snapshot, before the reap ran: not this boot's to judge.
    a.create(record({ id: "fresh", pid: 2_000_000_000 }));
    await b.reapOrphansAsync(ids);
    expect(b.get("boot")?.status).toBe("stopped");
    expect(b.get("fresh")?.status).toBe("recording");
  });

  it("boot reaping leaves a record another live server owns (#358)", async () => {
    const p = newPath();
    const a = new SessionStore(p);
    a.load();
    // Owned by a running process (the parent) that started before the record.
    a.create(record({ id: "theirs", pid: 2_000_000_000, serverPid: process.ppid, serverStartedAt: new Date().toISOString() }));
    const b = new SessionStore(p);
    b.load();
    await b.reapOrphansAsync(b.liveIds());
    expect(b.get("theirs")?.status).toBe("recording");
    // A real PowerShell query: seconds on a CI runner.
  }, 30_000);
});

describe("processInfoAsync (#358)", () => {
  it("is null for a pid that cannot exist", async () => {
    expect(await processInfoAsync(-1)).toBeNull();
    expect(await processInfoAsync(2_000_000_000)).toBeNull();
  }, 30_000);

  it.runIf(process.platform === "win32")("reads the same image as processInfo", async () => {
    // A cold PowerShell start on a loaded windows-arm64 runner can take over
    // the 10 s production limit (#372), so give each lookup 40 s here.
    const info = await processInfoAsync(process.pid, 40_000);
    expect(info).not.toBeNull();
    expect(info?.image.toLowerCase()).toBe(processInfo(process.pid, 40_000)?.image.toLowerCase());
  }, 90_000);
});

describe("isLockStale (#55)", () => {
  it("is stale when the holder is dead, the lock is old, or it is unreadable", () => {
    expect(isLockStale({ pid: 1, at: 1_000 }, 1_500, false)).toBe(true);
    expect(isLockStale({ pid: 1, at: 1_000 }, 1_000 + LOCK_STALE_MS + 1, true)).toBe(true);
    expect(isLockStale(null, 0, true)).toBe(true);
  });
  it("is held when the holder is alive and the lock is fresh", () => {
    expect(isLockStale({ pid: 1, at: 1_000 }, 1_500, true)).toBe(false);
  });
  it("judges a fresh lock with no readable pid (still being written) by age only", () => {
    expect(isLockStale({ at: 1_000 }, 1_500, false)).toBe(false);
    expect(isLockStale({ at: 1_000 }, 1_000 + LOCK_STALE_MS + 1, false)).toBe(true);
  });
});

describe("sessionAlive (#489)", () => {
  it("is the capture process for a recording and the holding server for a paused one", () => {
    const dead = 2_147_483_000;
    expect(sessionAlive({ status: "recording", pid: process.pid })).toBe(true);
    expect(sessionAlive({ status: "recording", pid: dead })).toBe(false);
    expect(sessionAlive({ status: "paused", pid: null, serverPid: process.pid })).toBe(true);
    expect(sessionAlive({ status: "paused", pid: null, serverPid: dead })).toBe(false);
    expect(sessionAlive({ status: "stopped", pid: process.pid, serverPid: process.pid })).toBe(false);
  });
});

describe("SessionStore across processes (#55)", () => {
  it("loses no record when several server processes write at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-lock-"));
    const registry = join(dir, "sessions.json");
    const sessionsModule = pathToFileURL(join(process.cwd(), "src", "utils", "sessions.ts")).href;
    const worker = join(dir, "worker.mts");
    writeFileSync(
      worker,
      `const { SessionStore } = await import(${JSON.stringify(sessionsModule)});
       const [registry, tag] = process.argv.slice(2);
       const store = new SessionStore(registry);
       store.load();
       for (let i = 0; i < 25; i++) {
         store.create({ id: tag + "-" + i, target: "full", outputPath: "o.mp4", fps: 30,
           quality: "standard", pid: null, status: "recording", startedAt: new Date().toISOString() });
       }`,
    );
    const stderr: string[] = [];
    const run = (tag: string) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ["--import", "tsx", worker, registry, tag], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("exit", (code) => {
          if (err) stderr.push(`${tag} (exit ${code}): ${err}`);
          resolve(code);
        });
      });
    const tags = ["p0", "p1", "p2", "p3", "p4", "p5"];
    try {
      const codes = await Promise.all(tags.map(run));
      expect(codes, stderr.join("\n")).toEqual([0, 0, 0, 0, 0, 0]);
      const ids = new Set((JSON.parse(readFileSync(registry, "utf8")) as SessionRecord[]).map((r) => r.id));
      const missing = tags.flatMap((t) => Array.from({ length: 25 }, (_, i) => `${t}-${i}`)).filter((id) => !ids.has(id));
      expect(missing, `missing ${missing.join(", ")}\n${stderr.join("\n")}`).toEqual([]);
      expect(existsSync(`${registry}.lock`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Six cold tsx starts plus 150 locked writes; a loaded CI runner needs room.
  }, 120_000);
});

describe("recorder process image (#182)", () => {
  it("expects node for wgc recordings and ffmpeg otherwise", () => {
    expect(expectedImage({ backend: "wgc" })).toBe("node.exe");
    expect(expectedImage({ backend: "gdigrab" })).toBe("ffmpeg.exe");
    expect(expectedImage({})).toBe("ffmpeg.exe");
    expect(expectedImage({ backend: "wgc", processImage: "electron.exe" })).toBe("electron.exe");
  });
  it("matches the image column of a tasklist CSV line", () => {
    const line = '"node.exe","4242","Console","1","52,120 K"\r\n';
    expect(tasklistHasImage(line, "node.exe")).toBe(true);
    expect(tasklistHasImage(line, "NODE.EXE")).toBe(true);
    expect(tasklistHasImage(line, "ffmpeg.exe")).toBe(false);
    expect(tasklistHasImage("INFO: No tasks are running which match the specified criteria.", "node.exe")).toBe(false);
  });
});

describe("classifyUnrequestedExit (#240)", () => {
  const base = { backend: "gdigrab" as const, maxDurationSec: 60, elapsedMs: 60_500 };
  it("reports a closed window, not the cap", () => {
    expect(classifyUnrequestedExit({ ...base, backend: "wgc", code: WGC_WINDOW_CLOSED_EXIT, elapsedMs: 5_000 })).toEqual({ status: "stopped", endReason: "window_closed" });
  });
  it("calls a clean exit the cap only once the cap could have fired", () => {
    expect(classifyUnrequestedExit({ ...base, code: 0 })).toEqual({ status: "stopped", endReason: "max_duration" });
    expect(classifyUnrequestedExit({ ...base, code: 0, elapsedMs: 5_000 })).toEqual({ status: "stopped", endReason: "stopped" });
    expect(classifyUnrequestedExit({ ...base, code: 0, maxDurationSec: 0 })).toEqual({ status: "stopped", endReason: "stopped" });
  });
  it("treats any other non-zero exit as a crash", () => {
    expect(classifyUnrequestedExit({ ...base, code: 1 })).toEqual({ status: "failed", endReason: "crashed" });
    expect(classifyUnrequestedExit({ ...base, code: WGC_WINDOW_CLOSED_EXIT })).toEqual({ status: "failed", endReason: "crashed" });
  });
});

describe("tryUpdate (#207)", () => {
  it("logs a failed registry write instead of throwing", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-try-"));
    const store = new SessionStore(join(dir, "sessions.json"));
    store.load();
    store.create({ id: "r", target: "full", outputPath: "o.mp4", fps: 30, quality: "standard", pid: null, status: "recording", startedAt: new Date().toISOString() });
    store.persist = () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    expect(() => store.update("r", { status: "stopped" })).toThrow(/ENOSPC/);
    expect(() => store.tryUpdate("r", { status: "stopped" })).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("recycled server pid (#185)", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const rec = { startedAt: new Date(start + 60_000).toISOString(), serverStartedAt: new Date(start).toISOString(), serverImage: "node.exe" };

  it("accepts the owner itself and trusts a pid whose details cannot be read", () => {
    expect(isSameServer(rec, { image: "NODE.EXE", startMs: start - 200 })).toBe(true);
    expect(isSameServer(rec, null)).toBe(true);
  });
  it("rejects a process that started after the owner, or runs another image", () => {
    expect(isSameServer(rec, { image: "node.exe", startMs: start + 120_000 })).toBe(false);
    expect(isSameServer(rec, { image: "chrome.exe", startMs: start })).toBe(false);
    // Older records: judged against the record's own start.
    expect(isSameServer({ startedAt: rec.startedAt }, { image: "x.exe", startMs: start + 120_000 })).toBe(false);
    expect(isSameServer({ startedAt: rec.startedAt }, { image: "x.exe", startMs: start })).toBe(true);
  });
  it("parses the process query output", () => {
    expect(parseProcessInfo("node.exe|1793154113389\r\n")).toEqual({ image: "node.exe", startMs: 1793154113389 });
    expect(parseProcessInfo("")).toBeNull();
  });
  it("stamps this server's identity", () => {
    const id = serverIdentity();
    expect(id.serverPid).toBe(process.pid);
    expect(Date.parse(id.serverStartedAt!)).toBeLessThanOrEqual(Date.now());
  });

  it.skipIf(process.platform !== "win32")("reaps a record whose server pid now belongs to a newer process", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const p = join(tmpdir(), `sc-recycled-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    try {
      await new Promise((r) => child.once("spawn", r));
      // A CIM query right after spawn can miss the process on a loaded
      // runner; poll until its details are readable (#330).
      let info = processInfo(child.pid!);
      for (let i = 0; !info && i < 10; i++) {
        await new Promise((r) => setTimeout(r, 500));
        info = processInfo(child.pid!);
      }
      expect(info?.image.toLowerCase()).toBe("node.exe");
      expect(Math.abs(info!.startMs - Date.now())).toBeLessThan(30_000);
      const old = new Date(Date.now() - 600_000).toISOString();
      const live = new Date(info!.startMs).toISOString();
      writeFileSync(p, JSON.stringify([
        record({ id: "phantom", pid: null, serverPid: child.pid, serverStartedAt: old, serverImage: "node.exe", startedAt: old }),
        record({ id: "owned", pid: null, serverPid: child.pid, serverStartedAt: live, serverImage: "node.exe" }),
      ]));
      const store = new SessionStore(p);
      store.load();
      store.reapOrphans();
      expect(store.get("phantom")?.status).toBe("stopped");
      expect(store.get("owned")?.status).toBe("recording");
    } finally {
      child.kill();
      rmSync(p, { force: true });
    }
  }, 120_000);
});

describe("stale-lock takeover (#185)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("removes the lock it judged stale, but puts back one that replaced it", () => {
    dir = mkdtempSync(join(tmpdir(), "sc-stale-"));
    const lock = join(dir, "sessions.json.lock");
    const stale = JSON.stringify({ pid: 0, at: 1 });
    writeFileSync(lock, stale);
    expect(breakStaleLock(lock, stale)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    // Another waiter already took over: the lock now holds a fresh owner.
    const fresh = JSON.stringify({ pid: process.pid, at: Date.now() });
    writeFileSync(lock, fresh);
    expect(breakStaleLock(lock, stale)).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe(fresh);
    expect(readdirSync(dir)).toEqual(["sessions.json.lock"]);
    expect(breakStaleLock(join(dir, "missing.lock"), stale)).toBe(false);
  });

  it("leaves the lock alone while another waiter is breaking it, and clears a guard left behind (#513)", () => {
    dir = mkdtempSync(join(tmpdir(), "sc-stale-"));
    const lock = join(dir, "sessions.json.lock");
    const stale = JSON.stringify({ pid: 0, at: 1 });
    writeFileSync(lock, stale);
    writeFileSync(`${lock}.break`, "");
    // Another waiter holds the guard: never touch the lock, not even to move it.
    expect(breakStaleLock(lock, stale)).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe(stale);
    expect(existsSync(`${lock}.break`)).toBe(true);
    // A guard as old as a stale lock was left by a waiter that died: cleared,
    // so the next try takes the stale lock over.
    const old = (Date.now() - LOCK_STALE_MS - 5_000) / 1000;
    utimesSync(`${lock}.break`, old, old);
    expect(breakStaleLock(lock, stale)).toBe(false);
    expect(breakStaleLock(lock, stale)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not delete a lock another holder took over while it ran", () => {
    dir = mkdtempSync(join(tmpdir(), "sc-stale-"));
    const registry = join(dir, "sessions.json");
    const other = JSON.stringify({ pid: process.pid + 1, at: Date.now() });
    withRegistryLock(registry, () => writeFileSync(`${registry}.lock`, other));
    expect(readFileSync(`${registry}.lock`, "utf8")).toBe(other);
    withRegistryLock(join(dir, "b.json"), () => undefined);
    expect(existsSync(join(dir, "b.json.lock"))).toBe(false);
  });
});

describe("recorder pid-reuse guard (#284)", () => {
  const spawned = Date.parse("2026-01-01T00:00:00Z");
  const rec = { backend: "wgc" as const, processImage: "node.exe", pidSpawnedAt: spawned };

  it("accepts the recorder it spawned, within the slack", () => {
    expect(isSameRecorder(rec, { image: "NODE.EXE", startMs: spawned + 200 })).toBe(true);
    expect(isSameRecorder(rec, { image: "node.exe", startMs: spawned - 1000 })).toBe(true);
  });
  it("rejects a process that started after the spawn (a recycled pid)", () => {
    expect(isSameRecorder(rec, { image: "node.exe", startMs: spawned + 60_000 })).toBe(false);
  });
  it("rejects a different image", () => {
    expect(isSameRecorder(rec, { image: "code.exe", startMs: spawned })).toBe(false);
  });
  it("defers to the image check when details are unreadable or the record has no spawn time", () => {
    expect(isSameRecorder(rec, null)).toBe(true);
    expect(isSameRecorder({ backend: "wgc" }, { image: "node.exe", startMs: spawned + 60_000 })).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("does not claim a live node process started after the record's spawn", async () => {
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      // Poll until its details can be read instead of a fixed sleep (#605):
      // an unreadable process would otherwise give a wrong verdict below.
      let info = processInfo(other.pid!);
      for (let i = 0; !info && i < 10; i++) {
        await new Promise((r) => setTimeout(r, 500));
        info = processInfo(other.pid!);
      }
      expect(info, "the child's process details").not.toBeNull();
      const pid = other.pid ?? null;
      const base = { pid, backend: "wgc" as const, processImage: "node.exe" };
      expect(isOwnRecorder({ ...base, pidSpawnedAt: Date.now() - 600_000 })).toBe(false);
      expect(isOwnRecorder({ ...base, pidSpawnedAt: Date.now() })).toBe(true);
    } finally {
      other.kill();
    }
  }, 30_000);
});

describe("foreignStopRefusal (#286)", () => {
  it("refuses a gdigrab or ddagrab recording another live instance owns, paused included", () => {
    expect(foreignStopRefusal(record({ serverPid: 999 }), 1000, true)).toMatch(/another running screencast-mcp instance \(pid 999\)/);
    expect(foreignStopRefusal(record({ serverPid: 999, status: "paused", backend: "ddagrab" }), 1000, true)).not.toBeNull();
  });
  it("allows its own recordings, a dead owner's, older records and wgc (stop-file handoff)", () => {
    expect(foreignStopRefusal(record({ serverPid: 1000 }), 1000, true)).toBeNull();
    expect(foreignStopRefusal(record({ serverPid: 999 }), 1000, false)).toBeNull();
    expect(foreignStopRefusal(record({}), 1000, true)).toBeNull();
    expect(foreignStopRefusal(record({ serverPid: 999, backend: "wgc" }), 1000, true)).toBeNull();
  });
  it("refuses another instance's wgc recording once it has parts: both would join them (#529)", () => {
    const part = { path: "out.mp4", startMs: 1, durationSec: 3 };
    // Paused: the owner holds the parts; resumed: a later part is recording.
    expect(foreignStopRefusal(record({ serverPid: 999, backend: "wgc", status: "paused", segments: { parts: [part] } }), 1000, true)).toMatch(/another running/);
    expect(foreignStopRefusal(record({ serverPid: 999, backend: "wgc", segments: { parts: [part], current: { path: "out.mp4.parts/1.mp4", startMs: 2 } } }), 1000, true)).toMatch(/another running/);
    // One part still recording: the stop-file handoff still applies.
    expect(foreignStopRefusal(record({ serverPid: 999, backend: "wgc", segments: { parts: [], current: { path: "out.mp4", startMs: 1 } } }), 1000, true)).toBeNull();
  });
});
