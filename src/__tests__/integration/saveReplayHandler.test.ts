/**
 * save_replay through the MCP handler (#544): the default suite never ran
 * its success path. Two finished segment rings are written from lavfi
 * through the args start_recording uses, and sessions point at them: a
 * running and a stopped buffer, a request past the buffer, a buffer holding
 * less than asked, the event sidecar, and an unknown session.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks } from "../../utils/ffmpeg.js";
import { captureKeyframeArgs } from "../../utils/targets.js";
import { resolveQuality } from "../../utils/encode.js";
import { eventPaths } from "../../utils/events.js";
import { replayWrap, segmentOutputArgs, type ReplayBuffer } from "../../utils/replay.js";
import type { SessionRecord } from "../../utils/sessions.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("save_replay handler (#544)", { timeout: 120_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "sc-savereplay-"));
  let client: Client;
  const startMs = Date.now();

  /** A finished ring of `footageSec` seconds in a buffer of `bufferSec`. */
  function ring(name: string, bufferSec: number, footageSec: number, events = false): ReplayBuffer {
    const dir = join(home, "replay", `buf-${name}`);
    mkdirSync(dir, { recursive: true });
    const buf: ReplayBuffer = {
      dir,
      bufferSec,
      segmentSec: 2,
      wrap: replayWrap(bufferSec),
      ...(events ? { events: { raw: join(dir, "events.raw"), keys: "masked" as const, startMs, frame: { x: 0, y: 0, w: 320, h: 240 } } } : {}),
    };
    if (buf.events) {
      const lines: string[] = [];
      for (let ms = 0; ms <= 20_000; ms += 500) lines.push(`${startMs + ms},down,10,20,left`);
      writeFileSync(buf.events.raw, lines.join("\n") + "\n");
    }
    const capture = [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30",
      ...resolveQuality("draft"),
      ...captureKeyframeArgs(30),
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
      "-t", String(footageSec),
      join(home, "unused.mp4"),
    ];
    const r = spawnSync(FFMPEG, segmentOutputArgs(capture, buf), { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`ring ${name}: ${r.stderr}`);
    return buf;
  }

  const session = (id: string, status: SessionRecord["status"], replay: ReplayBuffer): SessionRecord =>
    ({ id, target: "full", outputPath: join(home, `${id}.mp4`), fps: 30, quality: "draft", pid: null, status, startedAt: new Date(startMs).toISOString(), replay }) as SessionRecord;

  beforeAll(async () => {
    process.env.SCREENCAST_HOME = home;
    const full = ring("full", 4, 8, true);
    const young = ring("young", 30, 4);
    const { createServer } = await import("../../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "save-replay-test", version: "0" });
    await client.connect(b);
    const { getStore } = await import("../../context.js");
    getStore().create(session("rp-run", "recording", full));
    getStore().create(session("rp-stop", "stopped", full));
    getStore().create(session("rp-young", "stopped", young));
  }, 60_000);
  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "save_replay", arguments: args });
    return {
      isError: res.isError === true,
      text: (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      data: res.structuredContent as Record<string, unknown>,
    };
  };

  it("saves the last seconds of a running buffer, with its event log beside it", async () => {
    const r = await call({ sessionId: "rp-run", lastSec: 3, output: join(home, "last3.mp4") });
    expect(r.isError, r.text).toBe(false);
    expect(existsSync(join(home, "last3.mp4"))).toBe(true);
    expect(r.data.durationSec as number).toBeGreaterThan(2.5);
    expect(r.data.durationSec as number).toBeLessThan(3.5);
    expect(r.data.bufferRunning).toBe(true);
    expect(r.data.note).toContain("The buffer keeps running");
    expect(existsSync(eventPaths(join(home, "last3.mp4")).jsonl)).toBe(true);
  });

  it("caps a request at the buffer, and says a stopped buffer no longer records", async () => {
    const r = await call({ sessionId: "rp-stop", lastSec: 600, output: join(home, "capped.mp4") });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.durationSec as number).toBeLessThanOrEqual(4.2);
    expect(r.data.bufferRunning).toBe(false);
    expect(r.data.note).toMatch(/^Capped at the buffer length \(4s\)\./);
    expect(r.data.note).toContain("This buffer is no longer recording");
  });

  it("says when the buffer held less than asked", async () => {
    const r = await call({ sessionId: "rp-young", lastSec: 20, output: join(home, "young.mp4") });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.durationSec as number).toBeLessThan(5);
    expect(r.data.note).toContain("held less footage than requested");
  });

  it("refuses an unknown session", async () => {
    const r = await call({ sessionId: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No session with id "nope".');
  });
});
