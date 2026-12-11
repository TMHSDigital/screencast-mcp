/**
 * The `screencast-mcp review` client: calls the review page relays are
 * confined to the recording's folder and the working folder (plus
 * SCREENCAST_HOME), like any client with roots.
 */
import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryWorks, runFfmpeg } from "../utils/ffmpeg.js";
import { setClientRoots } from "../utils/paths.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

const base = mkdtempSync(join(tmpdir(), "sc-review-client-"));
process.env.SCREENCAST_HOME = join(base, "home");
afterAll(() => {
  setClientRoots(null);
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!AVAILABLE)("review client roots", { timeout: 60_000 }, () => {
  it("writes beside the recording but not in an unrelated folder", async () => {
    const recDir = join(base, "recordings");
    const other = join(base, "other");
    mkdirSync(recDir, { recursive: true });
    mkdirSync(other, { recursive: true });
    const src = join(recDir, "src.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=1", "-pix_fmt", "yuv420p", src]);
    const { connectReviewClient } = await import("../cli.js");
    const { client } = await connectReviewClient(src);
    try {
      const steps = [{ op: "trim", start: 0, end: 0.5 }];
      const away = await client.callTool({ name: "pipeline", arguments: { input: src, steps, output: join(other, "out.mp4") } });
      expect(away.isError).toBe(true);
      expect((away.content as Array<{ text?: string }>)[0]!.text).toMatch(/outside the allowed directories/);
      expect(existsSync(join(other, "out.mp4"))).toBe(false);
      const beside = await client.callTool({ name: "pipeline", arguments: { input: src, steps, output: join(recDir, "cut.mp4") } });
      expect(beside.isError ?? false).toBe(false);
      expect(existsSync(join(recDir, "cut.mp4"))).toBe(true);
    } finally {
      await client.close();
    }
  });
});
