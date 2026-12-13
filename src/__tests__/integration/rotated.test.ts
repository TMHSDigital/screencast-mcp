/** #613/#614: phone clips with a rotation flag through backdrop and concat. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, probeMedia, runFfmpeg } from "../../utils/ffmpeg.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);

const home = mkdtempSync(join(tmpdir(), "sc-rotated-it-"));
process.env.SCREENCAST_HOME = home;
const p = (name: string) => join(home, name);

describe.skipIf(!AVAILABLE)("rotated inputs", { timeout: 180_000 }, () => {
  let client: Client;
  const flat = p("flat.mp4");
  const rot = p("rot.mp4");

  beforeAll(async () => {
    const { createServer } = await import("../../server.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    client = new Client({ name: "rotated-it", version: "0.0.0" });
    await client.connect(clientSide);
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", flat,
    ]);
    // A 90-degree display matrix: stored 320x240, shown 240x320.
    await runFfmpeg(["-y", "-display_rotation", "90", "-i", flat, "-c", "copy", rot]);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (res.isError) throw new Error(text);
    return JSON.parse(text) as Record<string, unknown>;
  }

  it("backdrop renders a rotated clip at an even size (#613)", async () => {
    expect((await probeMedia(rot)).rotation).toBeDefined();
    const out = p("bd.mp4");
    await call("backdrop", { input: rot, output: out });
    const info = await probeMedia(out);
    expect((info.width ?? 1) % 2).toBe(0);
    expect((info.height ?? 1) % 2).toBe(0);
    expect(info.height!).toBeGreaterThan(info.width!);
  });

  it("concat re-encodes clips that differ only in rotation (#614)", async () => {
    // Stored 240x320 and turned: it shows 320x240, the same size as flat.
    const tall = p("tall.mp4");
    const turned = p("turned.mp4");
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc2=s=240x320:r=30:d=1", "-f", "lavfi", "-i", "sine=f=440:d=1:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", tall,
    ]);
    await runFfmpeg(["-y", "-display_rotation", "90", "-i", tall, "-c", "copy", turned]);
    const out = p("joined.mp4");
    const r = await call("concat", { inputs: [flat, turned], output: out });
    expect(r.mode).toBe("reencode");
    expect(String(r.reason)).toMatch(/rotation/);
  });
});
