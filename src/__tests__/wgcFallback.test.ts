/** #436: an idle window that gives WGC no first frame records through gdigrab. */
import { describe, it, expect } from "vitest";
import { wgcFallbackWanted, WGC_FALLBACK_NOTE } from "../tools/startRecording.js";
import { ScreencastError } from "../utils/errors.js";

const noFrame = new ScreencastError("Recording failed to start (window capture exited immediately):\nwgc: the window produced no frame in 10s");

describe("wgcFallbackWanted", () => {
  it("falls back when WGC got no first frame and backend was left unset", () => {
    expect(wgcFallbackWanted(undefined, noFrame)).toBe(true);
    expect(wgcFallbackWanted(undefined, new Error("Recording failed to start (window capture exited immediately):\nwgc: no frame was captured from the window"))).toBe(true);
  });
  it("keeps failing when the caller asked for a backend", () => {
    expect(wgcFallbackWanted("wgc", noFrame)).toBe(false);
    expect(wgcFallbackWanted("gdigrab", noFrame)).toBe(false);
  });
  it("does not fall back on other failures", () => {
    expect(wgcFallbackWanted(undefined, new Error("Recording failed to start (window capture exited immediately):\nwgc: capture failed: access denied"))).toBe(false);
    expect(wgcFallbackWanted(undefined, new Error("Recording failed to start (ffmpeg exited immediately):\nwgc: the window produced no frame in 10s"))).toBe(false);
    expect(wgcFallbackWanted(undefined, "nope")).toBe(false);
  });
  it("says which backend it used", () => {
    expect(WGC_FALLBACK_NOTE).toMatch(/gdigrab/);
  });
});
