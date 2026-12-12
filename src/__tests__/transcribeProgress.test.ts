/** transcribe reports progress through a long whisper pass (#494). */
import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const calls = vi.hoisted(() => [] as string[][]);
// ffmpeg itself is faked at spawn: it reports output time as -progress does
// and exits 0. (Mocking runFfmpeg does not reach jobs.ts through the import
// cycle media.ts is in.)
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...real,
    // ffmpeg.ts's own calls reach its unmocked requireFfmpeg, which checks
    // the binaries with spawnSync: answer as a working ffmpeg, so the test
    // runs where none is installed (the publish job).
    spawnSync: () => ({ status: 0, stdout: "", stderr: "", pid: 0, output: [], signal: null }),
    spawn: (_cmd: string, args: string[]) => {
      calls.push(args);
      const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, kill: () => true });
      setImmediate(() => {
        for (const s of [10, 20, 30, 40]) child.stdout.write(`out_time_us=${s * 1_000_000}\nprogress=continue\n`);
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    },
  };
});
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
  hasFilter: () => true,
  probeMedia: async () => ({ durationSec: 40, videoDurationSec: 40, audioCodec: "aac", width: 320, height: 240, fps: 30 }),
}));

const dir = mkdtempSync(join(tmpdir(), "sc-transcribe-"));
process.env.SCREENCAST_HOME = dir;
// Full paths, so ffmpeg.ts does not look the bare names up on PATH (the
// publish job has none); spawnSync above answers for them.
process.env.FFMPEG_PATH = join(dir, "ffmpeg.exe");
process.env.FFPROBE_PATH = join(dir, "ffprobe.exe");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("transcribe progress (#494)", () => {
  it("sends progress notifications while whisper runs", async () => {
    const input = join(dir, "talk.mp4");
    const model = join(dir, "ggml-tiny.en.bin");
    writeFileSync(input, "video");
    writeFileSync(model, "model");
    const { createServer } = await import("../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "transcribe-progress", version: "0.0.0" });
    await client.connect(clientSide);
    const progress: number[] = [];
    try {
      const res = await client.callTool({ name: "transcribe", arguments: { input, model } }, undefined, { onprogress: (p) => progress.push(p.progress) });
      expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
      expect(calls.at(-1)!.slice(0, 2)).toEqual(["-progress", "pipe:1"]);
      expect(progress).toEqual([25, 50, 75, 100]);
    } finally {
      await client.close();
    }
  });

  /** Call a tool with a progress token; returns the result and the progress seen. */
  async function callWithProgress(name: string, args: Record<string, unknown>) {
    const { createServer } = await import("../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "transcribe-progress", version: "0.0.0" });
    await client.connect(clientSide);
    const progress: number[] = [];
    try {
      const res = await client.callTool({ name, arguments: args }, undefined, { onprogress: (p) => progress.push(p.progress) });
      return { res, progress };
    } finally {
      await client.close();
    }
  }

  it("a pipeline's whisper pass reports the first half, the encode the rest", async () => {
    const input = join(dir, "pipe.mp4");
    writeFileSync(input, "video");
    process.env.SCREENCAST_WHISPER_MODEL = join(dir, "ggml-tiny.en.bin");
    calls.length = 0;
    const { res, progress } = await callWithProgress("pipeline", { input, steps: [{ op: "burn_subtitles", transcribe: true }], output: join(dir, "pipe-out.mp4") });
    expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
    const whisper = calls.findIndex((a) => a.some((x) => x.includes("whisper=")));
    expect(whisper, JSON.stringify(calls)).toBeGreaterThanOrEqual(0);
    expect(calls[whisper]!.slice(0, 2)).toEqual(["-progress", "pipe:1"]);
    expect(progress).toEqual([12, 25, 37, 50, 62, 75, 87, 100]);
  });

  it("index_recording's whisper pass reports the second half", async () => {
    const input = join(dir, "idx.mp4");
    writeFileSync(input, "video");
    process.env.SCREENCAST_WHISPER_MODEL = join(dir, "ggml-tiny.en.bin");
    calls.length = 0;
    const { res, progress } = await callWithProgress("index_recording", { input, transcript: "whisper", force: true });
    expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
    const whisper = calls.find((a) => a.some((x) => x.includes("whisper=")));
    expect(whisper?.slice(0, 2), JSON.stringify(calls)).toEqual(["-progress", "pipe:1"]);
    expect(progress.slice(-4)).toEqual([62, 75, 87, 100]);
    expect(progress.every((p, i) => i === 0 || p > progress[i - 1]!)).toBe(true);
  });
});
