/** #640: extract_audio, export_gif and convert refuse an output name whose
 * extension contradicts the format, before ffmpeg runs. */
import { describe, it, expect, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const jobs: string[][] = [];
vi.mock("../utils/ffmpeg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/ffmpeg.js")>();
  return {
    ...actual,
    requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }) as never,
    probeMedia: async () => ({ width: 640, height: 480, fps: 30, durationSec: 2, audioCodec: "opus" }),
  };
});
vi.mock("../utils/jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/jobs.js")>();
  return { ...actual, probeDuration: async () => 2, runEditJob: async (a: string[]) => void jobs.push(a) };
});
const anim: { format?: string; output?: string }[] = [];
vi.mock("../utils/animExport.js", () => ({
  exportAnimation: async (_i: string, output: string, o: { format: string }) => {
    anim.push({ format: o.format, output });
    return { outputPath: output };
  },
}));

import { register as registerExtract } from "../tools/extractAudio.js";
import { register as registerGif } from "../tools/exportGif.js";
import { register as registerConvert } from "../tools/convert.js";
import { captureRegisteredTools } from "../server.js";

type Res = { isError?: boolean; content?: { text?: string }[] };
type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<Res>;
function handler(register: (s: McpServer) => void): Handler {
  let h: Handler | undefined;
  const fake = { registerTool: (_n: string, _m: unknown, fn: Handler) => (h = fn) };
  captureRegisteredTools(fake as unknown as McpServer);
  register(fake as unknown as McpServer);
  return h!;
}
const text = (r: Res) => r.content?.map((c) => c.text ?? "").join(" ") ?? "";
const extra = { signal: undefined };

describe("output extension must fit the format (#640)", () => {
  it("extract_audio wav into .mp3 is refused before ffmpeg", async () => {
    jobs.length = 0;
    const r = await handler(registerExtract)({ input: "package.json", format: "wav", output: "a-640.mp3" }, extra);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/format wav writes \.wav/);
    expect(jobs).toHaveLength(0);
  });

  it("extract_audio copy of opus into .m4a is refused; .ogg and .mka are accepted", async () => {
    jobs.length = 0;
    const bad = await handler(registerExtract)({ input: "package.json", format: "copy", output: "a-640.m4a" }, extra);
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/opus/);
    for (const out of ["a-640.ogg", "a-640.MKA"]) {
      const ok = await handler(registerExtract)({ input: "package.json", format: "copy", output: out, overwrite: true }, extra);
      expect(ok.isError).toBeFalsy();
    }
    expect(jobs).toHaveLength(2);
  });

  it("export_gif refuses webp into .gif, and reads the format from a .webp name", async () => {
    anim.length = 0;
    const bad = await handler(registerGif)({ input: "package.json", format: "webp", output: "x-640.gif" }, extra);
    expect(bad.isError).toBe(true);
    const ok = await handler(registerGif)({ input: "package.json", output: "x-640.webp", overwrite: true }, extra);
    expect(ok.isError).toBeFalsy();
    expect(anim.at(-1)?.format).toBe("webp");
  });

  it("convert refuses format webm into .mp4", async () => {
    const r = await handler(registerConvert)({ input: "package.json", format: "webm", output: "c-640.mp4" }, extra);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/format webm writes \.webm or \.mkv/);
  });
});
