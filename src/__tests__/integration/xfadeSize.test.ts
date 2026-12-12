/** xfade_transition keeps the first clip's frame unless told otherwise (#616). */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, probeMedia, runFfmpeg } from "../../utils/ffmpeg.js";

const AVAILABLE = binaryWorks(process.env.FFMPEG_PATH || "ffmpeg") && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("xfade_transition size", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-xfade-"));
  process.env.SCREENCAST_HOME = dir;
  let client: Client;
  beforeAll(async () => {
    for (const n of ["a", "b"]) {
      await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=15:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(dir, `${n}.mp4`)]);
    }
    const { createServer } = await import("../../server.js");
    const [x, y] = InMemoryTransport.createLinkedPair();
    await createServer().connect(x);
    client = new Client({ name: "xfade-size", version: "0" });
    await client.connect(y);
  });
  afterAll(async () => {
    await client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders at the first clip's size and fps, or at the size given", async () => {
    const call = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: "xfade_transition", arguments: { inputA: join(dir, "a.mp4"), inputB: join(dir, "b.mp4"), duration: 0.5, ...args } });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      return probeMedia(String((r.structuredContent as { outputPath: string }).outputPath));
    };
    const same = await call({});
    expect([same.width, same.height, Math.round(same.fps ?? 0)]).toEqual([320, 240, 15]);
    const given = await call({ width: 640, height: 360, fps: 30 });
    expect([given.width, given.height, Math.round(given.fps ?? 0)]).toEqual([640, 360, 30]);
  });
});
