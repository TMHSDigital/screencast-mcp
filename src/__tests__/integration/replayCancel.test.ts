/** A cancelled save_replay leaves no file at its output (#633): the cut goes
 * to a partial file that is moved into place only once it is complete. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryWorks, runFfmpeg } from "../../utils/ffmpeg.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);
const home = mkdtempSync(join(tmpdir(), "sc-replay-cancel-"));
process.env.SCREENCAST_HOME = home;
const BUFFER_SEC = 30;
const template = join(home, "template");
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe.skipIf(!AVAILABLE)("save_replay cancelled during its cut", () => {
  beforeAll(async () => {
    const { replayWrap } = await import("../../utils/replay.js");
    mkdirSync(template, { recursive: true });
    const wrap = String(replayWrap(BUFFER_SEC));
    await runFfmpeg([
      "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=1280x720:r=30:d=${BUFFER_SEC}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-f", "segment", "-segment_time", "2", "-segment_wrap", wrap,
      "-segment_list", join(template, "segments.csv"), "-segment_list_type", "csv", "-segment_list_size", wrap,
      "-segment_format", "mpegts", join(template, "seg%05d.ts"),
    ], 120_000);
  }, 180_000);

  it("leaves no output and no partial behind", async () => {
    const { saveReplay, replayRoot, replayWrap } = await import("../../utils/replay.js");
    const dir = join(replayRoot(), "buf-cancel");
    cpSync(template, dir, { recursive: true });
    const outDir = join(home, "recordings");
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, "wanted.mp4");
    const ac = new AbortController();
    const save = saveReplay(
      { dir, bufferSec: BUFFER_SEC, segmentSec: 2, wrap: replayWrap(BUFFER_SEC) },
      { ffmpeg: FFMPEG, ffprobe: FFPROBE, lastSec: BUFFER_SEC, output: out, live: false, reencode: true, quality: "standard", signal: ac.signal },
    ).then(() => "resolved", () => "rejected");
    // Cancel once the cut has started writing (to the output or a partial).
    const writing = () => readdirSync(outDir).some((f) => statSync(join(outDir, f)).size > 0);
    for (let k = 0; k < 1500 && !writing(); k++) await new Promise((r) => setTimeout(r, 10));
    expect(writing()).toBe(true);
    ac.abort();
    expect(await save).toBe("rejected");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(outDir).filter((f) => f.includes(".partial."))).toEqual([]);
  }, 120_000);

  it("a stop waits for a save already running: the clip is kept and the buffer still goes (#632)", async () => {
    const { saveReplay, finishReplay, replayRoot, replayWrap } = await import("../../utils/replay.js");
    const dir = join(replayRoot(), "buf-race");
    cpSync(template, dir, { recursive: true });
    const outDir = join(home, "recordings");
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, "raced.mp4");
    const buf = { dir, bufferSec: BUFFER_SEC, segmentSec: 2, wrap: replayWrap(BUFFER_SEC) };
    const save = saveReplay(buf, { ffmpeg: FFMPEG, ffprobe: FFPROBE, lastSec: BUFFER_SEC, output: out, live: false, reencode: true, quality: "standard" });
    // The stop arrives while the save is copying and cutting.
    await new Promise((r) => setTimeout(r, 50));
    const stop = finishReplay(buf, { save: false, output: join(outDir, "unused.mp4") });
    // A save asked for once the stop has begun is refused.
    await expect(saveReplay(buf, { ffmpeg: FFMPEG, ffprobe: FFPROBE, lastSec: 4, output: join(outDir, "late.mp4"), live: false })).rejects.toThrow(/being stopped/);
    const [saved, stopped] = await Promise.all([save, stop]);
    expect(saved.durationSec).toBeGreaterThan(20);
    expect(existsSync(out)).toBe(true);
    expect(stopped).toMatchObject({ saved: false, discarded: true });
    expect(existsSync(dir)).toBe(false);
  }, 120_000);
});

