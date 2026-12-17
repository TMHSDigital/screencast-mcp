/**
 * Every writing tool refuses output == input (even with overwrite: true),
 * including secondary inputs (overlay, music, subtitles, timeline clips,
 * fromEdit sources, and sessionId targets). Runs everywhere without ffmpeg.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EDIT_SPEC_VERSION, editSpecPath, sourceStamp } from "../utils/editSpec.js";

vi.mock("../utils/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg-mock", ffprobe: "ffprobe-mock" }),
  hasFilter: async () => true,
  probeMedia: async () => ({
    width: 320,
    height: 240,
    fps: 30,
    durationSec: 4,
    videoDurationSec: 4,
    videoCodec: "h264",
    audioCodec: "aac",
  }),
  runFfmpeg: async () => {
    throw new Error("ffmpeg should not run when output == input");
  },
  runFfmpegBuffer: async () => Buffer.alloc(0),
  runCapture: async () => ({ stdout: "", stderr: "" }),
}));

vi.mock("../utils/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/jobs.js")>()),
  runEditJob: async () => {
    throw new Error("runEditJob should not run when output == input");
  },
}));

const home = mkdtempSync(join(tmpdir(), "sc-out-in-"));
process.env.SCREENCAST_HOME = home;
const p = (name: string) => join(home, name);

let client: Client;
const fx = {
  mp4: p("input.mp4"),
  mp4b: p("input-b.mp4"),
  png: p("overlay.png"),
  wav: p("music.wav"),
  srt: p("subs.srt"),
  spec: editSpecPath(p("prior.mp4")),
  timelineSpec: p("prior-tl.mp4.timeline.json"),
};

beforeAll(async () => {
  writeFileSync(fx.mp4, "video-a");
  writeFileSync(fx.mp4b, "video-b");
  writeFileSync(fx.png, "png");
  writeFileSync(fx.wav, "wav");
  writeFileSync(
    p("input.perf.jsonl"),
    JSON.stringify({ t: 0, sysCpu: 10, sysMem: 20, cpu: 15, rssMB: 100 }) + "\n",
  );
  writeFileSync(
    p("input.events.jsonl"),
    JSON.stringify({ t: 0.5, type: "down", x: 10, y: 10, inFrame: true, button: "left" }) + "\n",
  );
  writeFileSync(
    fx.srt,
    "1\n00:00:00,100 --> 00:00:01,000\nHello\n",
  );
  writeFileSync(
    fx.spec,
    JSON.stringify({
      version: EDIT_SPEC_VERSION,
      tool: "pipeline",
      serverVersion: "0.0.0",
      createdAt: new Date().toISOString(),
      source: sourceStamp(fx.mp4),
      output: p("prior.mp4"),
      steps: [{ op: "scale", width: 160 }],
    }),
  );
  writeFileSync(
    fx.timelineSpec,
    JSON.stringify({
      version: 1,
      tool: "timeline",
      createdAt: new Date().toISOString(),
      output: p("prior-tl.mp4"),
      args: { clips: [{ file: fx.mp4, out: 1 }] },
    }),
  );

  const { createServer } = await import("../server.js");
  const { getStore } = await import("../context.js");
  getStore().create({
    id: "rec-guard",
    target: "full",
    outputPath: fx.mp4,
    fps: 30,
    quality: "standard",
    pid: null,
    status: "stopped",
    startedAt: new Date().toISOString(),
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  client = new Client({ name: "out-in-guard", version: "0.0.0" });
  await client.connect(clientSide);
});

afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text?: string }>)
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  return { isError: res.isError === true, text };
}

describe("output == input guard across writing tools", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["trim", { input: fx.mp4, start: 0, end: 1, output: fx.mp4, overwrite: true }, "input"],
    ["concat", { inputs: [fx.mp4, fx.mp4b], output: fx.mp4b, overwrite: true }, "second input"],
    ["convert", { input: fx.mp4, format: "mp4", output: fx.mp4, overwrite: true }, "input"],
    ["crop", { input: fx.mp4, x: 0, y: 0, width: 160, height: 120, output: fx.mp4, overwrite: true }, "input"],
    ["scale", { input: fx.mp4, width: 160, output: fx.mp4, overwrite: true }, "input"],
    ["speed", { input: fx.mp4, factor: 2, output: fx.mp4, overwrite: true }, "input"],
    ["overlay", { input: fx.mp4, overlay: fx.png, x: 0, y: 0, width: 32, output: fx.mp4, overwrite: true }, "input"],
    ["overlay", { input: fx.mp4, overlay: fx.mp4b, x: 0, y: 0, width: 32, output: fx.mp4b, overwrite: true }, "overlay"],
    ["compose", { inputs: [{ path: fx.mp4 }, { path: fx.mp4b }], output: fx.mp4b, overwrite: true }, "compose input"],
    ["perf_overlay", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["translate_subtitles", { input: fx.srt, language: "spa", translations: ["Hola"], output: fx.srt, overwrite: true }, "srt"],
    ["callout", { input: fx.mp4, items: [{ type: "box", x: 10, y: 10, width: 40, height: 40 }], output: fx.mp4, overwrite: true }, "input"],
    ["keystroke_overlay", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["cursor", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["backdrop", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["compress", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["extract_audio", { input: fx.wav, format: "wav", output: fx.wav, overwrite: true }, "input"],
    ["normalize_audio", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["denoise", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
    ["burn_subtitles", { input: fx.mp4, subtitles: fx.srt, output: fx.mp4, overwrite: true }, "input"],
    ["chapters", { input: fx.mp4, chapters: [{ start: 0, title: "Intro" }], output: fx.mp4, overwrite: true }, "input"],
    ["chapters", { sessionId: "rec-guard", chapters: [{ start: 0, title: "Intro" }], output: fx.mp4, overwrite: true }, "sessionId"],
    ["clip", { input: fx.mp4, segments: [{ start: 0, end: 1 }], output: fx.mp4, overwrite: true }, "input"],
    ["cut_by_transcript", { input: fx.mp4, srt: fx.srt, remove: [1], output: fx.mp4, overwrite: true }, "input"],
    ["redact_region", { input: fx.mp4, regions: [{ x: 0, y: 0, width: 32, height: 32 }], output: fx.mp4, overwrite: true }, "input"],
    ["xfade_transition", { inputA: fx.mp4, inputB: fx.mp4b, output: fx.mp4b, overwrite: true }, "inputB"],
    ["assemble_highlights", { clips: [fx.mp4, fx.mp4b], output: fx.mp4, overwrite: true }, "clip"],
    ["music_bed", { video: fx.mp4, music: fx.wav, output: fx.mp4, overwrite: true }, "video"],
    ["reframe", { input: fx.mp4, aspect: "1:1", output: fx.mp4, overwrite: true }, "input"],
    ["zoom", { input: fx.mp4, keyframes: [{ t: 0.5, x: 0, y: 0, width: 160, height: 120 }], output: fx.mp4, overwrite: true }, "input"],
    ["pipeline", { input: fx.mp4, steps: [{ op: "scale", width: 160 }], output: fx.mp4, overwrite: true }, "input"],
    ["pipeline", { input: fx.mp4, steps: [{ op: "overlay", layers: [{ file: fx.mp4b, x: 0, y: 0 }] }], output: fx.mp4b, overwrite: true }, "step overlay"],
    ["pipeline", { input: fx.mp4, steps: [{ op: "music", music: fx.mp4b }], output: fx.mp4b, overwrite: true }, "step music"],
    ["pipeline", { fromEdit: fx.spec, output: fx.mp4, overwrite: true }, "fromEdit source"],
    ["pipeline", { fromEdit: fx.spec, retarget: "style", input: fx.mp4b, output: fx.mp4b, overwrite: true }, "fromEdit retarget"],
    ["timeline", { clips: [{ file: fx.mp4, out: 1 }, { file: fx.mp4b, out: 1 }], output: fx.mp4b, overwrite: true }, "timeline clip"],
    ["timeline", { clips: [{ file: fx.mp4, out: 1 }], audio: [{ file: fx.mp4b, at: 0 }], output: fx.mp4b, overwrite: true }, "timeline audio"],
    ["timeline", { fromSpec: fx.timelineSpec, output: fx.mp4, overwrite: true }, "fromSpec clip"],
    ["export_preset", { input: fx.mp4, platform: "square", output: fx.mp4, overwrite: true }, "input"],
    ["contact_sheet", { input: fx.mp4, output: fx.mp4, overwrite: true }, "input"],
  ];

  it.each(cases)("%s refuses output == %s even with overwrite: true", async (tool, args) => {
    const res = await call(tool, args);
    expect(res.isError, `${tool}: ${res.text}`).toBe(true);
    expect(res.text).toMatch(/resolves to an input file/i);
    expect(res.text).toMatch(/-edited\./i);
  });
});
