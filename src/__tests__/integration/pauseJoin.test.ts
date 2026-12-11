/**
 * Joining a paused recording's parts (#528): parts of different sizes (a
 * window resized while paused) must come out as one playable file, not a
 * stream-copy join whose later part is garbled.
 */
import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryWorks, probeMedia, runCapture, runFfmpeg } from "../../utils/ffmpeg.js";
import { finishSegments, partPath, partsDir } from "../../utils/pause.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);
const dir = mkdtempSync(join(tmpdir(), "sc-pausejoin-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fragmented mp4 part like the recorders write: `sec` seconds of test pattern at w x h. */
async function part(path: string, w: number, h: number, sec: number): Promise<void> {
  await runFfmpeg([
    "-y", "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:r=30:d=${sec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-movflags", "+frag_keyframe+empty_moov+default_base_moof", path,
  ]);
}

describe.skipIf(!AVAILABLE)("pause join (#528)", () => {
  it("joins parts of different sizes into one playable file at the first part's size", async () => {
    const output = join(dir, "resized.mp4");
    mkdirSync(partsDir(output), { recursive: true });
    await part(output, 320, 240, 2);
    await part(partPath(output, 1), 480, 270, 2);
    const res = await finishSegments(
      output,
      [
        { path: output, startMs: 0, durationSec: 2 },
        { path: partPath(output, 1), startMs: 5000, durationSec: 2 },
      ],
      { ffmpeg: FFMPEG, webcamCodec: [] },
    );
    expect(res.error).toBeUndefined();
    expect(res.joined).toBe(true);
    const info = await probeMedia(output);
    expect([info.width, info.height]).toEqual([320, 240]);
    expect(info.durationSec ?? 0).toBeGreaterThan(3.8);
    // Every frame has the track's size. ffmpeg itself decodes a mid-stream
    // size change without complaint, so a decode check would pass; players
    // that trust the track header do not.
    const frames = await runCapture(FFPROBE, ["-v", "error", "-select_streams", "v", "-show_entries", "frame=width,height", "-of", "csv=p=0", output], 60_000);
    const sizes = new Set(frames.stdout.split(/\r?\n/).map((l) => l.replace(/,$/, "").trim()).filter(Boolean));
    expect([...sizes]).toEqual(["320,240"]);
    expect(res.reencoded).toMatch(/width|height/);
    expect(existsSync(partsDir(output))).toBe(false);
  }, 120_000);

  it("still joins same-size parts by stream copy", async () => {
    const output = join(dir, "same.mp4");
    mkdirSync(partsDir(output), { recursive: true });
    await part(output, 320, 240, 2);
    await part(partPath(output, 1), 320, 240, 2);
    const res = await finishSegments(
      output,
      [
        { path: output, startMs: 0, durationSec: 2 },
        { path: partPath(output, 1), startMs: 5000, durationSec: 2 },
      ],
      { ffmpeg: FFMPEG, webcamCodec: [] },
    );
    expect(res.joined).toBe(true);
    expect(res.reencoded).toBeUndefined();
    expect((await probeMedia(output)).durationSec ?? 0).toBeGreaterThan(3.8);
  }, 120_000);
});
