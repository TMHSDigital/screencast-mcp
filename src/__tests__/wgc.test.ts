/** #113: recording one window through Windows Graphics Capture. */
import { describe, it, expect } from "vitest";
import { defined } from "./testUtils.js";
import { buildWgcEncodeArgs, buildWgcGrabArgs, FrameAssembler, framesDue, framesToWrite, nudgeScript, parseRawSize, startBanner, yuv420FrameBytes, wgcStopFile } from "../utils/wgc.js";
import { parseCaptureStart } from "../utils/clock.js";

const CFG = { ffmpeg: "ffmpeg", hwnd: 4242, fps: 15, encode: ["-c:v", "libx264", "-crf", "23", "-pix_fmt", "yuv420p"], output: "o.mp4", maxDurationSec: 0 };

describe("wgc recorder helpers", () => {
  it("grabs one window by handle as even-sized raw yuv420p, flushed per frame", () => {
    const a = buildWgcGrabArgs(4242, 15);
    const graph = a[a.indexOf("-i") + 1];
    expect(graph).toBe("gfxcapture=hwnd=4242:max_framerate=15,hwdownload,format=bgra,crop=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p");
    expect(a.slice(a.indexOf("-flush_packets"), a.indexOf("-flush_packets") + 2)).toEqual(["-flush_packets", "1"]);
    expect(a.slice(-3)).toEqual(["-f", "rawvideo", "-"]);
    expect(() => buildWgcGrabArgs(0, 15)).toThrow(/handle/);
  });

  it("reads the frame size from the output stream line, not the input", () => {
    const stderr = [
      "Input #0, lavfi, from 'gfxcapture=hwnd=1':",
      "  Stream #0:0: Video: wrapped_avframe, d3d11, 403x333, 30 fps",
      "Output #0, rawvideo, to 'pipe:':",
      "  Stream #0:0: Video: rawvideo (I420 / 0x30323449), yuv420p(progressive), 402x332, q=2-31, 30 fps",
    ].join("\n");
    expect(parseRawSize(stderr)).toEqual({ width: 402, height: 332 });
    expect(parseRawSize(defined(stderr.split("Output")[0]))).toBeNull();
    expect(yuv420FrameBytes(402, 332)).toBe(200196);
  });

  it("encodes raw frames from stdin at a fixed rate into a fragmented mp4", () => {
    const a = buildWgcEncodeArgs(400, 300, CFG);
    expect(a.join(" ")).toContain("-f rawvideo -pix_fmt yuv420p -s 400x300 -framerate 15 -i pipe:0 -c:v libx264");
    expect(a).toContain("+frag_keyframe+empty_moov+default_base_moof");
    expect(a.at(-1)).toBe("o.mp4");
    expect(a).not.toContain("dshow");
  });

  it("records system audio from dshow beside the frames when asked (#316)", () => {
    const a = buildWgcEncodeArgs(400, 300, { ...CFG, audioDevice: "Stereo Mix (Realtek)" }).join(" ");
    expect(a).toContain("-i pipe:0 -f dshow -i audio=Stereo Mix (Realtek) -map 0:v -map 1:a -c:v libx264");
    expect(a).toContain("-c:a aac");
    // The recorder stops by closing stdin; the endless device must not hold the encoder open.
    expect(a).toContain("-shortest");
  });

  it("paces frames to wall-clock time", () => {
    expect(framesDue(0, 15)).toBe(1);
    expect(framesDue(66, 15)).toBe(1);
    expect(framesDue(67, 15)).toBe(2);
    expect(framesDue(1000, 30)).toBe(31);
  });

  it("keeps the frames owed when the encoder is behind instead of skipping them (#446)", () => {
    const fb = 100;
    // Caught up: nothing to write.
    expect(framesToWrite(10, 10, 0, fb, 4)).toBe(0);
    // Owed 3, empty pipe: write all 3.
    expect(framesToWrite(7, 10, 0, fb, 4)).toBe(3);
    // Owed 30, pipe full: write nothing now, and the debt stays (written is not advanced).
    expect(framesToWrite(0, 30, 4 * fb, fb, 4)).toBe(0);
    // The pipe drained a little: write only what fits.
    expect(framesToWrite(0, 30, 150, fb, 4)).toBe(2);
    // Simulate a slow encoder: every frame due is written in the end, so the
    // frame count (and so the video's length) matches the wall clock.
    let written = 0;
    let queued = 0;
    for (let tick = 1; tick <= 100; tick++) {
      const due = tick * 2;
      const n = framesToWrite(written, due, queued, fb, 4);
      written += n;
      queued = Math.max(0, queued + n * fb - fb); // the encoder takes one frame per tick
    }
    expect(written).toBeLessThan(200);
    // The pipe drains after the stop and the rest is paid.
    while (written < 200) {
      const n = framesToWrite(written, 200, 0, fb, 4);
      expect(n).toBeGreaterThan(0);
      written += n;
    }
    expect(written).toBe(200);
  });

  it("prints a start banner the event log aligns to, like gdigrab's", () => {
    expect(parseCaptureStart(startBanner(1792936190232))).toBe(1792936190232);
  });

  it("nudges with a 1x1 erase+invalidate+update repaint until the window is gone", () => {
    const s = nudgeScript(4242, 200);
    expect(s).toContain("$r.R=1;$r.B=1");
    expect(s).toContain("0x0105"); // INVALIDATE | ERASE | UPDATENOW: covered windows need the erase
    expect(s).toContain("while([ScNudge]::IsWindow([IntPtr]4242))");
    expect(s).toContain("Start-Sleep -Milliseconds 200");
  });
});

describe("wgc recorder cleanup and stop file (#208, #182)", () => {
  it("stops repainting once the recorder process is gone", () => {
    const s = nudgeScript(4242, 200, 777);
    expect(s).toContain("Get-Process -Id 777");
    expect(s).toContain("-and $p -and !$p.HasExited");
    expect(nudgeScript(4242, 200)).not.toContain("Get-Process");
  });
  it("puts the stop file next to the output", () => {
    expect(wgcStopFile("C:/r/rec.mp4")).toBe("C:/r/rec.mp4.stop");
  });
});

describe("FrameAssembler (#282)", () => {
  // Three 10-byte frames, each filled with its index, fed in uneven chunks so
  // frames split across chunks and one chunk spans a frame boundary.
  const frame = (i: number) => Buffer.alloc(10, i);
  const stream = Buffer.concat([frame(1), frame(2), frame(3), Buffer.from([9, 9, 9])]);

  it("returns nothing until the frame size is known and a frame completes", () => {
    const a = new FrameAssembler();
    a.push(stream.subarray(0, 25));
    expect(a.take()).toBeNull();
    a.frameBytes = 10;
    const f = a.take();
    expect(f && [...f]).toEqual([...frame(2)]);
    expect(a.buffered).toBe(5);
  });

  it("cuts frames at the right boundaries across small chunks", () => {
    const a = new FrameAssembler();
    a.frameBytes = 10;
    const seen: number[][] = [];
    for (let i = 0; i < stream.length; i += 4) {
      a.push(stream.subarray(i, i + 4));
      const f = a.take();
      if (f) seen.push([...f]);
    }
    expect(seen).toEqual([[...frame(1)], [...frame(2)], [...frame(3)]]);
    expect(a.buffered).toBe(3);
    expect(a.take()).toBeNull();
  });

  it("keeps only the newest frame when several complete in one chunk", () => {
    const a = new FrameAssembler();
    a.frameBytes = 10;
    a.push(stream);
    const f = a.take();
    expect(f && [...f]).toEqual([...frame(3)]);
    expect(a.buffered).toBe(3);
  });

  it("does per-chunk work proportional to the chunk, not the partial frame", () => {
    const a = new FrameAssembler();
    a.frameBytes = 4096 * 1024;
    const chunk = Buffer.alloc(64 * 1024);
    const spy = { concat: 0 };
    const orig = Buffer.concat;
    Buffer.concat = ((list: readonly Uint8Array[], len?: number) => {
      spy.concat++;
      return orig(list, len);
    }) as typeof Buffer.concat;
    try {
      for (let i = 0; i < 63; i++) {
        a.push(chunk);
        expect(a.take()).toBeNull();
      }
      expect(spy.concat).toBe(0);
      a.push(chunk);
      expect(a.take()?.length).toBe(4096 * 1024);
      expect(spy.concat).toBe(1);
    } finally {
      Buffer.concat = orig;
    }
  });
});
