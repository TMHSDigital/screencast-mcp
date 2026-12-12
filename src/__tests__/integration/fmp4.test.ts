/** A part of a fragmented mp4 (#572): the init segment and the fragments from
 * a time on, with its clock moved to start at 0 and every frame unchanged. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryWorks, probeMedia, runFfmpeg } from "../../utils/ffmpeg.js";
import { FRAGMENTED_MP4 } from "../../utils/targets.js";
import { copyFragments, fragmentAt, fragmentLayout } from "../../utils/fmp4.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

const frameHashes = (path: string): string[] =>
  spawnSync(FFMPEG, ["-v", "error", "-i", path, "-map", "0:v", "-f", "framemd5", "-"], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(",").at(-1)!.trim());

describe.skipIf(!AVAILABLE)("copyFragments", { timeout: 120_000 }, () => {
  let dir = "";
  let src = "";
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sc-fmp4-"));
    src = join(dir, "rec.mp4");
    // 20 s at 10 fps with a keyframe every 2 s, and a sound track.
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=20", "-f", "lavfi", "-i", "sine=d=20", "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", ...FRAGMENTED_MP4, src]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the fragments from a time on, starting at 0, with the same frames", async () => {
    const layout = (await fragmentLayout(src, statSync(src).size))!;
    expect(layout.fragments.length).toBeGreaterThanOrEqual(10);
    const first = fragmentAt(layout.fragments, 11);
    expect(layout.fragments[first]!.t).toBeCloseTo(10, 1);
    const dest = join(dir, "tail.mp4");
    const shift = await copyFragments(src, dest, layout, first);
    expect(shift).toBeCloseTo(10, 1);
    expect(statSync(dest).size).toBeLessThan(statSync(src).size * 0.7);
    const info = await probeMedia(dest);
    expect(info.durationSec).toBeCloseTo(10, 0);
    expect(info.audioCodec).not.toBeNull();
    const all = frameHashes(src);
    const part = frameHashes(dest);
    expect(part).toHaveLength(100);
    expect(part).toEqual(all.slice(-part.length));
  });

  it("stops at the last complete fragment of a file still being written", async () => {
    const size = statSync(src).size;
    const full = (await fragmentLayout(src, size))!;
    // Cut in the middle of the last fragment's media data.
    const cut = (await fragmentLayout(src, full.fragments.at(-1)!.end - 100))!;
    expect(cut.fragments).toHaveLength(full.fragments.length - 1);
  });

  it("is null for a file that is not fragmented", async () => {
    const plain = join(dir, "plain.mp4");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", plain]);
    expect(await fragmentLayout(plain, statSync(plain).size)).toBeNull();
  });
});
