/** #428: export control for edits. */
import { describe, it, expect } from "vitest";
import { defaultContainer, exportArgs, firstPassArgs, parseRate, resolveExportEncoder, targetVideoRate } from "../utils/export.js";
import { planPipeline } from "../utils/pipeline.js";

describe("rates and targets", () => {
  it("parses bitrates", () => {
    expect(parseRate("8M")).toBe(8_000_000);
    expect(parseRate("192k")).toBe(192_000);
    expect(parseRate("1.5m")).toBe(1_500_000);
    expect(() => parseRate("fast")).toThrow(/Not a bitrate/);
  });
  it("sizes the video bitrate to fit the bytes after audio and overhead", () => {
    expect(targetVideoRate(10_000_000, 60, 160_000)).toBe(Math.floor((10_000_000 * 8 * 0.98) / 60 - 160_000));
    expect(() => targetVideoRate(100_000, 600, 160_000)).toThrow(/too small/);
    expect(() => targetVideoRate(10_000_000, 0, 0)).toThrow(/length/);
  });
});

describe("exportArgs", () => {
  it("uses crf for quality, with the codec's default container and audio", () => {
    const e = exportArgs({ codec: "hevc" }, "libx265", "standard", 10, true);
    expect(e.video).toEqual(["-c:v", "libx265", "-preset", "veryfast", "-crf", "27", "-tag:v", "hvc1", "-x265-params", "log-level=error", "-pix_fmt", "yuv420p"]);
    expect(e.container).toBe("mp4");
    expect(e.audio).toEqual(["-c:a", "aac", "-b:a", "160k"]);
    expect(defaultContainer("vp9")).toBe("webm");
    expect(exportArgs({ codec: "vp9" }, "libvpx-vp9", "standard", 10, true).audio).toEqual(["-c:a", "libopus", "-b:a", "128k"]);
  });
  it("hits a size target with two passes on libx264", () => {
    const e = exportArgs({ maxBytes: 5_000_000 }, "libx264", "standard", 20, true, "/tmp/pl");
    expect(e.twoPass).toBe(true);
    expect(e.video).toContain("-maxrate");
    expect(e.video.slice(-2)).toEqual(["-passlogfile", "/tmp/pl"]);
    expect(e.summary).toMatch(/kbps, two-pass/);
  });
  it("writes ProRes 422 HQ in a mov with PCM audio", () => {
    const e = exportArgs({ codec: "prores" }, "prores_ks", "high", 5, true);
    expect(e.container).toBe("mov");
    expect(e.video).toEqual(["-c:v", "prores_ks", "-profile:v", "3", "-vendor", "apl0", "-pix_fmt", "yuv422p10le"]);
    expect(e.audio).toEqual(["-c:a", "pcm_s16le"]);
  });
  it("picks the ProRes profile from the chroma and refuses size targets (#487)", () => {
    const four = exportArgs({ codec: "prores", pixFmt: "yuv444p" }, "prores_ks", "standard", 5, false);
    expect(four.video).toEqual(["-c:v", "prores_ks", "-profile:v", "4", "-vendor", "apl0", "-pix_fmt", "yuv444p10le"]);
    expect(four.summary).toMatch(/ProRes 4444/);
    expect(exportArgs({ codec: "prores", pixFmt: "10bit" }, "prores_ks", "standard", 5, false).video).toContain("yuv422p10le");
    expect(() => exportArgs({ codec: "prores", pixFmt: "yuv420p" }, "prores_ks", "standard", 5, false)).toThrow(/no 4:2:0/);
    expect(() => exportArgs({ codec: "prores", maxBytes: 50_000_000 }, "prores_ks", "standard", 60, false)).toThrow(/maxBytes does not apply/);
    expect(() => exportArgs({ codec: "prores", bitrate: "20M" }, "prores_ks", "standard", 60, false)).toThrow(/bitrate does not apply/);
    expect(() => exportArgs({ codec: "prores", crf: 20 }, "prores_ks", "standard", 60, false)).toThrow(/crf does not apply/);
  });
  it("uses a hardware encoder's own rate control and NV12", () => {
    const e = exportArgs({ codec: "av1", bitrate: "4M" }, "av1_nvenc", "standard", 10, false);
    expect(e.video).toEqual(["-c:v", "av1_nvenc", "-preset", "p4", "-rc", "vbr", "-b:v", "4000000", "-maxrate", "4800000", "-bufsize", "8000000", "-pix_fmt", "nv12"]);
    expect(e.audio).toEqual([]);
  });
  it("refuses impossible combinations", () => {
    expect(() => exportArgs({ codec: "prores", container: "webm" }, "prores_ks", "standard", 5, true)).toThrow(/cannot hold prores/);
    expect(() => exportArgs({ crf: 20, bitrate: "2M" }, "libx264", "standard", 5, true)).toThrow(/not both/);
    expect(() => exportArgs({ container: "webm", codec: "vp9", audioCodec: "aac" }, "libvpx-vp9", "standard", 5, true)).toThrow(/opus/);
  });
});

describe("firstPassArgs", () => {
  it("turns pass 2 into a silent pass 1 written nowhere", () => {
    const a = ["-y", "-i", "in.mp4", "-map", "[v]", "-map", "[aout]", "-c:v", "libx264", "-b:v", "1000", "-pass", "2", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "out.mp4"];
    const f = firstPassArgs(a, "out.mp4");
    expect(f).toContain("-an");
    expect(f[f.indexOf("-pass") + 1]).toBe("1");
    expect(f).not.toContain("-c:a");
    expect(f).not.toContain("out.mp4");
    expect(f.at(-2)).toBe("null");
  });
});

describe("resolveExportEncoder", () => {
  const has = (n: string) => n !== "libsvtav1";
  it("picks the CPU encoder, falling back from SVT to libaom for AV1", async () => {
    expect(await resolveExportEncoder({ codec: "av1" }, () => false, has)).toEqual({ encoder: "libaom-av1" });
  });
  it("takes the first working hardware encoder on auto, else the CPU with a note", async () => {
    expect(await resolveExportEncoder({ codec: "hevc", encoder: "auto" }, (n) => n === "hevc_qsv", has)).toEqual({ encoder: "hevc_qsv" });
    expect((await resolveExportEncoder({ encoder: "auto" }, () => false, has)).note).toMatch(/No hardware h264 encoder/);
  });
  it("runs the auto trials at once and keeps nvenc > qsv > amf whatever finishes first (#498)", async () => {
    const started: string[] = [];
    const finish = new Map<string, (ok: boolean) => void>();
    const works = (n: string) =>
      new Promise<boolean>((resolve) => {
        started.push(n);
        finish.set(n, resolve);
      });
    const pick = resolveExportEncoder({ encoder: "auto" }, works, has);
    await Promise.resolve();
    expect(started).toEqual(["h264_nvenc", "h264_qsv", "h264_amf"]);
    finish.get("h264_amf")!(true);
    finish.get("h264_qsv")!(true);
    finish.get("h264_nvenc")!(false);
    expect(await pick).toEqual({ encoder: "h264_qsv" });
  });
  it("refuses a named hardware encoder that fails or does not exist", async () => {
    await expect(resolveExportEncoder({ encoder: "nvenc" }, () => false, has)).rejects.toThrow(/failed a trial/);
    await expect(resolveExportEncoder({ codec: "vp9", encoder: "qsv" }, () => true, has)).rejects.toThrow(/no qsv encoder for vp9/);
  });
});

describe("pipeline encode", () => {
  it("replaces the default encode tail and refuses export steps", () => {
    const src = { width: 640, height: 360, fps: 30, durationSec: 10, hasAudio: true };
    const p = planPipeline("in.mp4", "out.mkv", [{ op: "scale", width: 320 }], src, {}, "standard", { export: { spec: { codec: "hevc", container: "mkv" }, encoder: "libx265" } });
    expect(p.args).toContain("libx265");
    expect(p.args).not.toContain("libx264");
    expect(p.args).not.toContain("-movflags");
    expect(p.export?.summary).toBe("hevc via libx265 (crf 27), mkv, aac audio");
    expect(() => planPipeline("in.mp4", "o.mp4", [{ op: "export_preset", platform: "youtube" }], src, {}, "standard", { export: { spec: {}, encoder: "libx264" } })).toThrow(/does not combine/);
  });
});
