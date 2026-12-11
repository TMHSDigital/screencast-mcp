/**
 * timeline's throwaway parts (#531): a clip with steps renders to a part in
 * edits/ that is deleted afterwards, and so must every sidecar the pipeline
 * wrote beside it (the retimed event log here).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg } from "../../utils/ffmpeg.js";
import { sidecarPath } from "../../utils/sidecars.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);
const home = mkdtempSync(join(tmpdir(), "sc-timelineparts-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe.skipIf(!AVAILABLE)("timeline parts (#531)", () => {
  let client: Client;
  beforeAll(async () => {
    const { createServer } = await import("../../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(b);
    client = new Client({ name: "timeline-parts", version: "0" });
    await client.connect(a);
  }, 120_000);
  afterAll(async () => client?.close());

  it("leaves no part or part sidecar in edits/ after a stepped clip", async () => {
    const clip = join(home, "rec.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
    // The recording's input event log, as start_recording { events: true } leaves it.
    writeFileSync(sidecarPath(clip, "events.jsonl"), [{ t: 0.5, type: "down", x: 20, y: 20 }, { t: 0.6, type: "up", x: 20, y: 20 }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const output = join(home, "out.mp4");
    const res = await client.callTool({
      name: "timeline",
      arguments: { clips: [{ file: clip, steps: [{ op: "crop", x: 0, y: 0, width: 160, height: 120 }] }, { file: clip }], output, quality: "draft" },
    });
    expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
    expect(existsSync(output)).toBe(true);
    const edits = join(home, "edits");
    const left = existsSync(edits) ? readdirSync(edits).filter((f) => f.startsWith("timeline-part")) : [];
    expect(left).toEqual([]);
  }, 120_000);
});
