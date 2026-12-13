/** #618/#626: video and audio stay the same length through freeze + reverse
 * and through a whole-clip speed change. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runCapture, runFfmpeg } from "../../utils/ffmpeg.js";
import { readMarkers, writeMarkers } from "../../utils/chapters.js";
import { copyFileSync } from "node:fs";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);

const home = mkdtempSync(join(tmpdir(), "sc-lengths-it-"));
process.env.SCREENCAST_HOME = home;
const p = (name: string) => join(home, name);

async function streams(f: string): Promise<{ video: number; audio: number }> {
  const r = await runCapture(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", f]);
  const s = JSON.parse(r.stdout).streams as Array<{ codec_type: string; duration: string }>;
  return Object.fromEntries(s.map((x) => [x.codec_type, Number(x.duration)])) as { video: number; audio: number };
}

describe.skipIf(!AVAILABLE)("stream lengths after time edits", { timeout: 240_000 }, () => {
  let client: Client;
  const src = p("src.mp4");
  const src10 = p("src10.mp4");

  beforeAll(async () => {
    const { createServer } = await import("../../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    client = new Client({ name: "lengths-it", version: "0.0.0" });
    await client.connect(clientSide);
    for (const [out, rate] of [[src, 30], [src10, 10]] as const) {
      await runFfmpeg([
        "-y", "-f", "lavfi", "-i", `testsrc2=s=160x120:r=${rate}:d=10`, "-f", "lavfi", "-i", "sine=f=440:d=10:r=48000",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out,
      ]);
    }
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function pipeline(input: string, steps: unknown[], name: string) {
    const output = p(name);
    const res = await client.callTool({ name: "pipeline", arguments: { input, steps, output } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return streams(output);
  }

  it("freeze then reverse keeps the audio as long as the video (#618)", async () => {
    const s = await pipeline(src, [{ op: "freeze", at: 3, duration: 2 }, { op: "reverse", start: 6, end: 8 }], "fr.mp4");
    expect(s.video).toBeCloseTo(12, 1);
    expect(Math.abs(s.audio - s.video)).toBeLessThan(0.1);
  });

  it("reverse twice keeps the audio as long as the video (#618)", async () => {
    const s = await pipeline(src, [{ op: "reverse", start: 1, end: 3 }, { op: "reverse", start: 6, end: 8 }], "rr.mp4");
    expect(Math.abs(s.audio - s.video)).toBeLessThan(0.1);
  });

  it("a whole-clip speed change adds no frames (#626)", async () => {
    const s = await pipeline(src10, [{ op: "speed", factor: 2 }], "sp.mp4");
    expect(s.video).toBeLessThanOrEqual(5.05);
    const out = p("sp-tool.mp4");
    const res = await client.callTool({ name: "speed", arguments: { input: src10, factor: 2, output: out } });
    expect(res.isError).toBeFalsy();
    expect((await streams(out)).video).toBeLessThanOrEqual(5.05);
  });

  it("a timeline clip with steps keeps only its own markers (#623)", async () => {
    const marked = p("marked.mp4");
    copyFileSync(src, marked);
    writeMarkers(marked, [{ t: 2, label: "Intro part" }, { t: 6, label: "Step two" }]);
    const plain = p("tl-plain.mp4");
    const stepped = p("tl-steps.mp4");
    for (const [output, steps] of [[plain, undefined], [stepped, [{ op: "fade", in: 0.5 }]]] as const) {
      const res = await client.callTool({ name: "timeline", arguments: { clips: [{ file: marked, in: 4, out: 9, ...(steps ? { steps } : {}) }], output } });
      expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    }
    const labels = (f: string) => readMarkers(f).map((m) => [m.t, m.label]);
    expect(labels(plain)).toEqual([[2, "Step two"]]);
    expect(labels(stepped)).toEqual(labels(plain));
  });

  it("one pipeline call writes the polished mp4 and more deliverables from it (#562)", async () => {
    const output = p("master.mp4");
    const gif = p("master.gif");
    const yt = p("master-youtube.mp4");
    const res = await client.callTool({
      name: "pipeline",
      arguments: {
        input: src10,
        steps: [{ op: "trim", start: 1, end: 4 }],
        output,
        exports: [{ op: "export_gif", maxBytes: 400_000, output: gif }, { op: "export_preset", platform: "youtube", output: yt }],
      },
    });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const data = res.structuredContent as { outputPath: string; outputs: Array<{ op: string; outputPath: string }> };
    expect(data.outputs.map((o) => [o.op, o.outputPath])).toEqual([["export_gif", gif], ["export_preset", yt]]);
    expect((await streams(output)).video).toBeCloseTo(3, 0);
    expect((await streams(yt)).video).toBeCloseTo(3, 0);
    const { statSync } = await import("node:fs");
    expect(statSync(gif).size).toBeGreaterThan(0);
  });

  it("trim and speed carry the recording's events, logs and markers onto the output's clock (#577)", async () => {
    const rec = p("withsidecars.mp4");
    copyFileSync(src, rec);
    const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
    writeFileSync(`${rec}.events.jsonl`, ['{"t":1,"type":"down","x":10,"y":10}', '{"t":5,"type":"down","x":20,"y":20}', '{"t":8,"type":"down","x":30,"y":30}'].join("\n") + "\n");
    writeFileSync(`${rec}.logs.jsonl`, ['{"t":5.5,"source":"app","level":"error","text":"boom"}'].join("\n") + "\n");
    writeMarkers(rec, [{ t: 6, label: "Crash" }]);
    const ts = (f: string) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l).t as number);
    const trimmed = p("withsidecars-trim.mp4");
    const tr = await client.callTool({ name: "trim", arguments: { input: rec, start: 4, end: 9, output: trimmed } });
    expect(tr.isError, JSON.stringify(tr.content)).toBeFalsy();
    expect(ts(`${trimmed}.events.jsonl`)).toEqual([1, 4]);
    expect(ts(`${trimmed}.logs.jsonl`)).toEqual([1.5]);
    expect(readMarkers(trimmed).map((m) => [m.t, m.label])).toEqual([[2, "Crash"]]);
    const fast = p("withsidecars-fast.mp4");
    const sp = await client.callTool({ name: "speed", arguments: { input: rec, factor: 2, output: fast } });
    expect(sp.isError, JSON.stringify(sp.content)).toBeFalsy();
    expect(ts(`${fast}.events.jsonl`)).toEqual([0.5, 2.5, 4]);
    expect(readMarkers(fast).map((m) => m.t)).toEqual([3]);
    expect(existsSync(`${fast}.logs.jsonl`)).toBe(true);
  });
});

