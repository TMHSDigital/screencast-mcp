/** stopWhen reads the screen only while the recording runs: a pause
 * captures nothing, as pause_recording promises. Capture, OCR and stop are
 * faked, as in startRecordingWatchers.test.ts. */
import { it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const readFramesMock = vi.hoisted(() => vi.fn());
const stopSessionMock = vi.hoisted(() => vi.fn(async () => ({})));
const grabs = vi.hoisted(() => ({ n: 0, whilePaused: 0, paused: false }));
vi.mock("../utils/ocrScan.js", async (orig) => ({ ...(await orig<object>()), readFrames: readFramesMock }));
vi.mock("../utils/still.js", async (orig) => ({
  ...(await orig<object>()),
  captureStill: async (_r: unknown, out: string) => {
    grabs.n++;
    if (grabs.paused) grabs.whilePaused++;
    writeFileSync(out, String(grabs.n));
  },
}));
vi.mock("../utils/monitors.js", async (orig) => ({
  ...(await orig<object>()),
  getMonitors: async () => [{ index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true }],
}));
vi.mock("../utils/ffmpeg.js", async (orig) => ({ ...(await orig<object>()), requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }) }));
vi.mock("../utils/lifecycle.js", async (orig) => ({ ...(await orig<object>()), stopSession: stopSessionMock }));

const home = mkdtempSync(join(tmpdir(), "sc-stopwhen-pause-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { getStore } = await import("../context.js");
const { watchStopWhen } = await import("../utils/sessionWatchers.js");

it("does not capture or stop on text while the recording is paused", async () => {
  const store = getStore();
  const id = "rec-stopwhen-paused";
  const outputPath = join(home, `${id}.mp4`);
  store.create({ id, target: "full", outputPath, fps: 30, quality: "standard", pid: null, status: "recording", startedAt: new Date().toISOString(), backend: "gdigrab" });
  // OCR: the text is not there while recording; it shows only during the pause.
  readFramesMock.mockImplementation(async () => [{ lines: grabs.paused ? [{ text: "Build failed", x: 0, y: 0, width: 100, height: 20, words: [{ text: "Build", x: 0, y: 0, width: 48, height: 20 }, { text: "failed", x: 52, y: 0, width: 48, height: 20 }] }] : [], width: 1920, height: 1080 }]);
  watchStopWhen(store, id, { target: "full", text: "Build failed", backend: "gdigrab" });
  await new Promise((r) => setTimeout(r, 200));
  // pause_recording's bookkeeping: status "paused", nothing running.
  store.update(id, { status: "paused", pid: null, segments: { parts: [{ path: outputPath, startMs: Date.now() - 5000, durationSec: 5 }] } });
  grabs.paused = true;
  await new Promise((r) => setTimeout(r, 4000)); // two poll intervals and more
  expect(grabs.n).toBeGreaterThan(0); // it did poll before the pause
  expect(grabs.whilePaused).toBe(0);
  expect(stopSessionMock).not.toHaveBeenCalled();
  store.endSession(id);
}, 15_000);
