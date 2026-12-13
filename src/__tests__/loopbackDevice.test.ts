/** #605: resolveLoopbackDevice's refusals and its cache, with ffmpeg stubbed. */
import { describe, it, expect, vi, beforeEach } from "vitest";

let stderr = "";
let fail: Error | null = null;
const runs: string[][] = [];
vi.mock("../utils/ffmpeg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/ffmpeg.js")>();
  return {
    ...actual,
    requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }) as never,
    runCapture: async (_bin: string, args: string[]) => {
      runs.push(args);
      if (fail) throw fail;
      return { code: 1, stdout: "", stderr };
    },
  };
});

const listing = (...names: string[]) => names.map((n) => `[dshow @ 0x1] "${n}" (audio)`).join("\n");

describe("resolveLoopbackDevice (#605)", () => {
  beforeEach(() => {
    vi.resetModules();
    runs.length = 0;
    fail = null;
  });

  it("picks the loopback device, and serves the next call from the cache", async () => {
    stderr = listing("Microphone (Realtek(R) Audio)", "Stereo Mix (Realtek(R) Audio)");
    const { resolveLoopbackDevice } = await import("../utils/audioDevices.js");
    expect(await resolveLoopbackDevice()).toBe("Stereo Mix (Realtek(R) Audio)");
    expect(await resolveLoopbackDevice()).toBe("Stereo Mix (Realtek(R) Audio)");
    expect(runs).toHaveLength(1);
  });

  it("refuses a listed microphone, names an unlisted device, and says when there is none", async () => {
    stderr = listing("Microphone (Realtek(R) Audio)");
    const { resolveLoopbackDevice } = await import("../utils/audioDevices.js");
    await expect(resolveLoopbackDevice("Microphone (Realtek(R) Audio)")).rejects.toThrow(/is not a system-audio loopback device/);
    await expect(resolveLoopbackDevice("Nope")).rejects.toThrow(/"Nope" not found\. Available dshow audio devices: Microphone/);
    await expect(resolveLoopbackDevice()).rejects.toThrow(/No system-audio loopback device found/);
  });

  it("says the enumeration itself failed when ffmpeg cannot list devices", async () => {
    fail = new Error("timed out");
    const { resolveLoopbackDevice } = await import("../utils/audioDevices.js");
    await expect(resolveLoopbackDevice()).rejects.toThrow(/Could not enumerate audio devices \(timed out\)/);
  });
});
