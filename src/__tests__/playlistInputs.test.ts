/**
 * Playlists and stream lists are not taken as inputs: ffmpeg would open the
 * files they name, which no path check sees.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertInputAllowed, assertNotListInput } from "../utils/paths.js";
import { binaryWorks, probeMedia, runFfmpeg } from "../utils/ffmpeg.js";

const dir = mkdtempSync(join(tmpdir(), "sc-playlist-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("assertNotListInput", () => {
  it.each(["a.m3u8", "a.M3U8", "a.m3u", "a.mpd", "a.sdp", "a.ffconcat", "a.hls"])("refuses %s", (name) => {
    expect(() => assertNotListInput(join(dir, name))).toThrow(/playlist or stream list/);
  });

  it.each(["a.mp4", "a.mkv", "a.ts", "a.wav", "a.png", "a.srt", "noext"])("lets %s through", (name) => {
    expect(() => assertNotListInput(join(dir, name))).not.toThrow();
  });

  it("is part of the input check, with or without confinement", () => {
    expect(() => assertInputAllowed(join(dir, "list.m3u8"))).toThrow(/playlist or stream list \(\.m3u8\)/);
  });
});

const AVAILABLE = binaryWorks(process.env.FFMPEG_PATH || "ffmpeg") && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("probeMedia", { timeout: 60_000 }, () => {
  it("refuses a file ffprobe reads as an HLS playlist, and still probes the clip it names", async () => {
    const clip = join(dir, "seg.ts");
    await runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=1", "-c:v", "libx264", "-f", "mpegts", clip]);
    const list = join(dir, "list.m3u8");
    writeFileSync(list, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n${clip}\n#EXT-X-ENDLIST\n`);
    await expect(probeMedia(list)).rejects.toThrow(/hls playlist or stream list/);
    expect((await probeMedia(clip)).width).toBe(160);
  });
});
