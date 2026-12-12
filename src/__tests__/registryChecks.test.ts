/**
 * Records read from the session registry file are held to what this server
 * writes there before their fields decide what is deleted or killed.
 */
import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDiskRecord, SessionStore, type SessionRecord } from "../utils/sessions.js";
import { discardReplay } from "../utils/replay.js";
import { isReplayDir, replayRoot } from "../utils/replayDir.js";

const home = mkdtempSync(join(tmpdir(), "sc-registry-checks-"));
const savedHome = process.env.SCREENCAST_HOME;
process.env.SCREENCAST_HOME = home;
afterAll(() => {
  if (savedHome === undefined) delete process.env.SCREENCAST_HOME;
  else process.env.SCREENCAST_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const out = join(home, "recordings", "rec.mp4");
const base = { id: "s", status: "paused", outputPath: out, pid: null, startedAt: "2026-01-01T00:00:00Z", target: "full", fps: 30, quality: "standard" } as unknown as SessionRecord;

describe("isReplayDir", () => {
  it("is a buf- folder directly under SCREENCAST_HOME/replay, nothing else", () => {
    expect(isReplayDir(join(replayRoot(), "buf-20260101-abc123"))).toBe(true);
    expect(isReplayDir(join(replayRoot(), "other"))).toBe(false);
    expect(isReplayDir(join(replayRoot(), "buf-x", "nested"))).toBe(false);
    expect(isReplayDir(join(home, "buf-x"))).toBe(false);
    expect(isReplayDir(join(replayRoot(), "..", "..", "buf-x"))).toBe(false);
    expect(isReplayDir(undefined)).toBe(false);
  });
});

describe("checkDiskRecord", () => {
  it("keeps what the server writes", () => {
    const r = checkDiskRecord({
      ...base,
      processImage: "ffmpeg.exe",
      replay: { dir: join(replayRoot(), "buf-1-aa"), bufferSec: 10, segmentSec: 2, wrap: 8 },
      segments: { parts: [{ path: out, startMs: 1, durationSec: 2 }, { path: join(`${out}.parts`, "part-001.mp4"), startMs: 3, durationSec: 2, webcamPath: join(`${out}.parts`, "webcam-001.mp4") }] },
    } as unknown as SessionRecord);
    expect(r.processImage).toBe("ffmpeg.exe");
    expect(r.replay?.dir).toBe(join(replayRoot(), "buf-1-aa"));
    expect(r.segments?.parts).toHaveLength(2);
  });

  it("drops a replay folder, a recorder image or a part that points elsewhere", () => {
    const victim = join(home, "victim");
    const r = checkDiskRecord({
      ...base,
      processImage: "explorer.exe",
      replay: { dir: victim, bufferSec: 10, segmentSec: 2, wrap: 8 },
      segments: {
        parts: [{ path: join(home, "elsewhere.mp4"), startMs: 1, durationSec: 2 }, { path: join(`${out}.parts`, "p.mp4"), startMs: 1, durationSec: 2, webcamPath: victim }],
        current: { path: victim, startMs: 1 },
      },
    } as unknown as SessionRecord);
    expect(r.replay).toBeUndefined();
    expect(r.processImage).toBeUndefined();
    expect(r.segments?.parts).toEqual([]);
    expect(r.segments?.current).toBeUndefined();
  });
});

describe("discardReplay", () => {
  it("deletes only a replay buffer folder", () => {
    const victim = join(home, "victim2");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "x");
    expect(discardReplay({ dir: victim })).toBe(false);
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);
    const buf = join(replayRoot(), "buf-test-1");
    mkdirSync(buf, { recursive: true });
    expect(discardReplay({ dir: buf })).toBe(true);
    expect(existsSync(buf)).toBe(false);
  });
});

describe("a paused session's capture plan", () => {
  it("comes from memory, not from an edited registry file", async () => {
    const path = join(home, "sessions-capture.json");
    const store = new SessionStore(path);
    const plan = { target: { kind: "full" }, opts: { fps: 30, quality: "standard" } };
    store.create({ ...base, id: "p1", capture: plan } as unknown as SessionRecord);
    store.markPaused("p1");
    // Another writer changes the plan on disk.
    const disk = JSON.parse(readFileSync(path, "utf8")) as Array<Record<string, unknown>>;
    disk[0]!.capture = { target: { kind: "full" }, opts: { fps: 30, quality: "standard", extraArgs: ["-f", "null"] } };
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(path, JSON.stringify(disk));
    expect(store.get("p1")?.capture).toEqual(plan);
  });
});

describe("paths in the registry file", () => {
  const unc = String.raw`\\host\share\x`;

  it("drops sidecar paths on a network share and records whose output is on one", () => {
    const r = checkDiskRecord({ ...base, events: { path: `${unc}.events.jsonl`, keys: "masked" }, perf: { path: `${unc}.perf.jsonl` } } as unknown as SessionRecord);
    expect(r.events).toBeUndefined();
    expect(r.perf).toBeUndefined();
    const path = join(home, "sessions-remote.json");
    writeFileSync(path, JSON.stringify([{ ...base, id: "far", status: "stopped", outputPath: `${unc}.mp4` }, { ...base, id: "near", status: "stopped" }]));
    const store = new SessionStore(path);
    store.load();
    expect(store.get("far")).toBeUndefined();
    expect(store.get("near")).toBeDefined();
  });

  it("keep a paused session's output from memory when the file is edited", async () => {
    const path = join(home, "sessions-output.json");
    const store = new SessionStore(path);
    store.create({ ...base, id: "p2", capture: { target: { kind: "full" }, opts: { fps: 30, quality: "standard" } } } as unknown as SessionRecord);
    store.markPaused("p2");
    for (const elsewhere of [join(home, "elsewhere.mp4"), `${unc}.mp4`]) {
      const disk = JSON.parse(readFileSync(path, "utf8")) as Array<Record<string, unknown>>;
      disk[0]!.outputPath = elsewhere;
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(path, JSON.stringify(disk));
      expect(store.get("p2")?.outputPath).toBe(out);
    }
  });
});
