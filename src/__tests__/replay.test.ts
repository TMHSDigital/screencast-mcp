import { describe, it, expect, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  MAX_REPLAY_SEC,
  copyShared,
  MIN_REPLAY_SEC,
  REPLAY_SEGMENT_SEC,
  REPLAY_SLACK_SEGMENTS,
  buildReplayCutArgs,
  cleanupReplayDirs,
  replayDirNames,
  finishReplay,
  replayEventsPatch,
  liveSegmentFile,
  parseSegmentList,
  pickSegments,
  planReplayBuffer,
  replayWrap,
  segmentListPath,
  segmentOutputArgs,
  sliceEvents,
  replayRoot,
} from "../utils/replay.js";
import { buildConcatArgs, concatListContent } from "../utils/media.js";
import { buildCaptureArgs } from "../utils/targets.js";
import { SessionStore, type SessionRecord } from "../utils/sessions.js";
import { stopSession } from "../utils/lifecycle.js";
import type { InputEvent } from "../utils/events.js";

const scratch: string[] = [];
/** Run `fn` with SCREENCAST_HOME at a fresh folder: replay buffers live
 * under its replay/ folder, the only place one is deleted from. */
async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const saved = process.env.SCREENCAST_HOME;
  const home = tempDir();
  process.env.SCREENCAST_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (saved === undefined) delete process.env.SCREENCAST_HOME;
    else process.env.SCREENCAST_HOME = saved;
  }
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "sc-replay-"));
  scratch.push(d);
  return d;
}
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("replay buffer planning (#197)", () => {
  it("sizes the ring to the buffer plus slack", () => {
    expect(replayWrap(60)).toBe(30 + REPLAY_SLACK_SEGMENTS);
    expect(replayWrap(5)).toBe(3 + REPLAY_SLACK_SEGMENTS);
    expect(replayWrap(10, 1)).toBe(10 + REPLAY_SLACK_SEGMENTS);
  });

  it("validates the buffer length and names a buf- directory", () => {
    const buf = planReplayBuffer(60);
    expect(buf).toMatchObject({ bufferSec: 60, segmentSec: REPLAY_SEGMENT_SEC, wrap: replayWrap(60) });
    expect(buf.dir).toMatch(/[\\/]replay[\\/]buf-[\w-]+$/);
    expect(planReplayBuffer(60).dir).not.toBe(buf.dir);
    expect(() => planReplayBuffer(MIN_REPLAY_SEC - 1)).toThrow(/replayBufferSec/);
    expect(() => planReplayBuffer(MAX_REPLAY_SEC + 1)).toThrow(/replayBufferSec/);
    expect(() => planReplayBuffer(10.5)).toThrow(/integer/);
  });
});

describe("segmentOutputArgs", () => {
  const capture = buildCaptureArgs(
    { kind: "region", x: 0, y: 0, w: 640, h: 480 },
    { fps: 15, quality: "draft", output: "C:/out/rec.mp4", maxDurationSec: 600 },
  );
  const buf = { dir: "C:/home/replay/buf-1", segmentSec: 2, wrap: 33 };
  const args = segmentOutputArgs(capture, buf);

  it("keeps the inputs, encoder, and cap but swaps the mp4 output for a segment ring", () => {
    expect(args).not.toContain("C:/out/rec.mp4");
    expect(args).not.toContain("-movflags");
    expect(args.slice(0, capture.indexOf("-movflags"))).toEqual(capture.slice(0, capture.indexOf("-movflags")));
    expect(args[args.indexOf("-t") + 1]).toBe("600");
    expect(args[args.indexOf("-f", args.indexOf("-c:v")) + 1]).toBe("segment");
    expect(args[args.indexOf("-segment_time") + 1]).toBe("2");
    expect(args[args.indexOf("-segment_wrap") + 1]).toBe("33");
    expect(args[args.indexOf("-segment_list_size") + 1]).toBe("33");
    expect(args[args.indexOf("-segment_list_type") + 1]).toBe("csv");
    expect(args[args.indexOf("-segment_format") + 1]).toBe("mpegts");
    expect(args[args.indexOf("-segment_format_options") + 1]).toBe("flush_packets=1");
    expect(args[args.indexOf("-segment_list") + 1]).toBe(segmentListPath(buf.dir));
    expect(args[args.indexOf("-force_key_frames") + 1]).toBe("expr:gte(t,n_forced*2)");
    expect(args.at(-1)).toBe(join(buf.dir, "seg%05d.ts"));
  });

  it("escapes a % in the buffer directory for the segment pattern", () => {
    const out = segmentOutputArgs(capture, { ...buf, dir: "C:/100%/buf-1" });
    expect(out.at(-1)).toBe(join("C:/100%%/buf-1", "seg%05d.ts"));
  });
});

describe("segment list", () => {
  const csv = [
    "seg00004.ts,8.000000,10.000000",
    "seg00000.ts,10.000000,12.000000",
    "garbage",
    "seg00001.ts,12.000000,13.5", // completed, short
    "seg0000", // torn while being rewritten
  ].join("\r\n");

  it("parses entries oldest first and skips torn lines", () => {
    expect(parseSegmentList(csv)).toEqual([
      { file: "seg00004.ts", index: 4, start: 8, end: 10 },
      { file: "seg00000.ts", index: 0, start: 10, end: 12 },
      { file: "seg00001.ts", index: 1, start: 12, end: 13.5 },
    ]);
    expect(parseSegmentList("")).toEqual([]);
  });

  it("picks the newest segments that cover the request", () => {
    const entries = parseSegmentList(csv);
    expect(pickSegments(entries, 1).map((e) => e.index)).toEqual([1]);
    expect(pickSegments(entries, 1.5).map((e) => e.index)).toEqual([1]);
    expect(pickSegments(entries, 2).map((e) => e.index)).toEqual([0, 1]);
    expect(pickSegments(entries, 99).map((e) => e.index)).toEqual([4, 0, 1]);
    expect(pickSegments([], 10)).toEqual([]);
  });

  it("names the segment being written, wrapping around the ring", () => {
    const entries = parseSegmentList(csv);
    expect(liveSegmentFile(entries, 5)).toBe("seg00002.ts");
    expect(liveSegmentFile([{ file: "seg00004.ts", index: 4, start: 0, end: 2 }], 5)).toBe("seg00000.ts");
    expect(liveSegmentFile([], 5)).toBe("seg00000.ts");
  });
});

describe("join and cut args", () => {
  it("quotes concat entries", () => {
    expect(concatListContent(["C:/a/0.ts", "C:/it's/1.ts"])).toBe("file 'C:/a/0.ts'\nfile 'C:/it'\\''s/1.ts'\n");
  });

  it("joins by stream copy", () => {
    expect(buildConcatArgs("list.txt", "joined.mp4", { quiet: true })).toEqual([
      "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "joined.mp4",
    ]);
  });

  it("cuts by stream copy with an input seek, or re-encodes", () => {
    const copy = buildReplayCutArgs("joined.mp4", "out.mp4", { startSec: 3.14159 });
    expect(copy).toEqual(["-y", "-v", "error", "-ss", "3.142", "-i", "joined.mp4", "-c", "copy", "-movflags", "+faststart", "out.mp4"]);
    expect(buildReplayCutArgs("j.mp4", "o.mp4", { startSec: -1 })).toContain("0");
    const re = buildReplayCutArgs("j.mp4", "o.mp4", { startSec: 1, reencode: true, quality: "draft", audio: true });
    expect(re).toContain("libx264");
    expect(re).not.toContain("copy");
    expect(re[re.indexOf("-c:a") + 1]).toBe("aac");
    expect(buildReplayCutArgs("j.mp4", "o.mp4", { startSec: 1, reencode: true })).not.toContain("-c:a");
  });
});

describe("sliceEvents", () => {
  const ev = (t: number): InputEvent => ({ t, type: "down", x: 1, y: 2, inFrame: true, button: "left" });
  it("keeps the window's events re-timed to the clip", () => {
    expect(sliceEvents([ev(1), ev(10.25), ev(12), ev(15.5)], 10, 15).map((e) => e.t)).toEqual([0.25, 2]);
  });
  it("starts with the window in front at the clip's first frame (#551)", () => {
    const focus = (t: number, app: string): InputEvent => ({ t, type: "focus", x: 0, y: 0, inFrame: false, app });
    const clip = sliceEvents([focus(2, "editor.exe"), focus(10, "browser.exe"), ev(70)], 60, 90);
    expect(clip.map((e) => [e.type, e.t, e.app])).toEqual([["focus", 0, "browser.exe"], ["down", 10, undefined]]);
    // A change right at the clip's start is not doubled.
    expect(sliceEvents([focus(10, "a.exe"), focus(60, "b.exe")], 60, 90).filter((e) => e.type === "focus")).toHaveLength(1);
  });
});

describe("replay directories", () => {
  it("cleanup removes buf- directories no live session owns, and nothing else", () => {
    const root = tempDir();
    for (const name of ["buf-a", "buf-b", "notes"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "buf-a", "seg00000.ts"), "x");
    writeFileSync(join(root, "keep.txt"), "x");
    expect(cleanupReplayDirs([join(root, "buf-b")], root)).toBe(1);
    expect(existsSync(join(root, "buf-a"))).toBe(false);
    expect(existsSync(join(root, "buf-b"))).toBe(true);
    expect(existsSync(join(root, "notes"))).toBe(true);
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
    expect(cleanupReplayDirs([], join(root, "missing"))).toBe(0);
  });

  it("cleanup with `only` leaves buffers made after the boot snapshot (#358)", () => {
    const root = tempDir();
    mkdirSync(join(root, "buf-old"));
    const atBoot = new Set(replayDirNames(root));
    mkdirSync(join(root, "buf-new"));
    expect(cleanupReplayDirs([], root, atBoot)).toBe(1);
    expect(existsSync(join(root, "buf-old"))).toBe(false);
    expect(existsSync(join(root, "buf-new"))).toBe(true);
  });

  it("replayEventsPatch puts a saved replay's event log on the session record (#451)", () => {
    const frame = { x: 0, y: 0, w: 100, h: 100 };
    const buf = { dir: "d", bufferSec: 10, segmentSec: 2, wrap: 8, events: { raw: "r.jsonl", keys: "masked" as const, startMs: 1, frame } };
    const save = { outputPath: "o.mp4", durationSec: 5, fromSec: 0, toSec: 5, segments: 3, includesLive: false, eventsPath: "o.mp4.events.jsonl", events: { clicks: 2 } };
    expect(replayEventsPatch(buf, { saved: true, discarded: true, save })).toEqual({
      events: { path: "o.mp4.events.jsonl", keys: "masked", summary: { clicks: 2 } },
    });
    // Nothing to record: discarded, a failed save, or a buffer without a logger.
    expect(replayEventsPatch(buf, { saved: false, discarded: true })).toEqual({});
    expect(replayEventsPatch(buf, undefined)).toEqual({});
    expect(replayEventsPatch({ ...buf, events: undefined }, { saved: true, discarded: true, save })).toEqual({});
  });

  it("finishReplay discards without save, and keeps the buffer when a save fails", () => withHome(async () => {
    const dir = join(replayRoot(), "buf-x");
    mkdirSync(dir, { recursive: true });
    const buf = { dir, bufferSec: 10, segmentSec: 2, wrap: 8 };
    const failed = await finishReplay(buf, { save: true, output: join(dir, "..", "o.mp4") });
    expect(failed).toMatchObject({ saved: false, discarded: false });
    expect(failed.error).toMatch(/ffmpeg/);
    expect(existsSync(dir)).toBe(true);
    const failedEmpty = await finishReplay(buf, {
      save: true,
      output: join(dir, "..", "o.mp4"),
      tools: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
    });
    expect(failedEmpty.error).toMatch(/no footage/);
    expect(existsSync(dir)).toBe(true);
    expect(await finishReplay(buf, { save: false, output: "o.mp4" })).toEqual({ saved: false, discarded: true });
    expect(existsSync(dir)).toBe(false);
  }));
});

describe("stopping a replay session", () => {
  it("discards the buffer by default and reports it", () => withHome(async (root) => {
    const dir = join(replayRoot(), "buf-stop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "seg00000.ts"), "x");
    const store = new SessionStore(join(root, "sessions.json"));
    store.load();
    const rec: SessionRecord = {
      id: "rec-replay",
      target: "full",
      outputPath: join(root, "out.mp4"),
      fps: 30,
      quality: "standard",
      pid: null,
      status: "recording",
      startedAt: new Date().toISOString(),
      replay: { dir, bufferSec: 10, segmentSec: 2, wrap: 8 },
    };
    store.create(rec);
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null; stdin: unknown };
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write: () => setImmediate(() => {
        child.exitCode = 0;
        child.emit("exit", 0);
      }),
      end: () => {},
    });
    store.attachChild(rec.id, child as unknown as ChildProcess);
    const res = await stopSession(store, rec, { reason: "stopped", probe: async () => null });
    expect(res.replay).toEqual({ saved: false, discarded: true });
    expect(existsSync(dir)).toBe(false);
    expect(res.record?.status).toBe("stopped");
  }));
});

describe("copyShared (#293)", () => {
  it("streams a file another handle is still writing, up to its size now", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-copy-"));
    const src = join(dir, "seg.ts");
    const dst = join(dir, "copy.ts");
    const { openSync, writeSync, closeSync, readFileSync } = await import("node:fs");
    const fd = openSync(src, "w");
    try {
      writeSync(fd, Buffer.alloc(300_000, 7));
      expect(await copyShared(src, dst)).toBe(300_000);
      expect(readFileSync(dst).equals(Buffer.alloc(300_000, 7))).toBe(true);
      writeFileSync(join(dir, "empty.ts"), "");
      expect(await copyShared(join(dir, "empty.ts"), join(dir, "e2.ts"))).toBe(0);
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
