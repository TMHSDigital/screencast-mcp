/**
 * stop_recording's preview (#414) against real ffmpeg: a poster or a small
 * contact sheet of the finished file comes back inline with its path, and a
 * file that cannot be previewed is reported without failing the stop.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg } from "../../utils/ffmpeg.js";
import type { SessionRecord } from "../../utils/sessions.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);

const home = mkdtempSync(join(tmpdir(), "sc-stoppreview-it-"));
process.env.SCREENCAST_HOME = home;

describe.skipIf(!AVAILABLE)("stop_recording preview (#414)", { timeout: 120_000 }, () => {
  const video = join(home, "take.mp4");
  let client: Client;
  let n = 0;

  beforeAll(async () => {
    await runFfmpeg([
      "-y", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=30",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", video,
    ]);
    const { createServer } = await import("../../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "stop-preview-test", version: "0" });
    await client.connect(b);
  });
  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** A session that already ended, so stop_recording reports its final state. */
  async function seed(outputPath: string): Promise<string> {
    const { getStore } = await import("../../context.js");
    const id = `prev-${++n}`;
    const record: SessionRecord = {
      id,
      target: "region:0,0,320,240",
      outputPath,
      fps: 30,
      quality: "standard",
      pid: null,
      status: "stopped",
      startedAt: new Date().toISOString(),
      backend: "gdigrab",
      durationSec: 4,
    } as SessionRecord;
    getStore().create(record);
    return id;
  }

  async function stop(args: Record<string, unknown>) {
    const res = await client.callTool({ name: "stop_recording", arguments: args });
    const content = res.content as Array<{ type: string; text?: string; mimeType?: string }>;
    return { isError: res.isError === true, images: content.filter((c) => c.type === "image"), data: res.structuredContent as Record<string, unknown> };
  }

  it("returns a sheet or a poster inline, with its path", async () => {
    for (const kind of ["sheet", "poster"] as const) {
      const r = await stop({ sessionId: await seed(video), preview: kind });
      expect(r.isError).toBe(false);
      const preview = r.data.preview as { kind: string; path: string };
      expect(preview.kind).toBe(kind);
      expect(existsSync(preview.path)).toBe(true);
      expect(r.images).toHaveLength(1);
      expect(r.images[0]!.mimeType).toBe("image/jpeg");
    }
  });

  it("still previews a stopped session whose join already finished (#505)", async () => {
    const { getStore } = await import("../../context.js");
    const id = await seed(video);
    // joinSegments never empties segments.parts (lifecycle.ts), so a session
    // that was paused or had a webcam keeps its parts after the join finishes,
    // same shape as the patch joinSegments itself would have written.
    getStore().tryUpdate(id, { segments: { parts: [{ path: video, startMs: 0, durationSec: 4 }], joined: true } });
    const r = await stop({ sessionId: id, preview: "poster" });
    expect(r.isError).toBe(false);
    const preview = r.data.preview as { kind: string; path?: string; error?: string };
    expect(preview.error).toBeUndefined();
    expect(preview.path).toBeTruthy();
    expect(r.images).toHaveLength(1);
  });

  it("adds nothing by default, and reports a preview it cannot make", async () => {
    const plain = await stop({ sessionId: await seed(video) });
    expect(plain.data.preview).toBeUndefined();
    expect(plain.images).toHaveLength(0);

    const bad = join(home, "not-a-video.mp4");
    writeFileSync(bad, "not a video");
    const r = await stop({ sessionId: await seed(bad), preview: "sheet" });
    expect(r.isError).toBe(false);
    expect(r.data.status).toBe("stopped");
    expect((r.data.preview as { error?: string }).error).toBeTruthy();
    expect(r.images).toHaveLength(0);
  });
});
