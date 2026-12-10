/** The shared wording for a failed helper run (#501) and a missing filter (#500). */
import { describe, it, expect } from "vitest";
import { runFailure, stderrTail } from "../utils/ffmpeg.js";
import { FULL_BUILD_HINT, requireFilter } from "../utils/capabilities.js";
import { ScreencastError } from "../utils/errors.js";

describe("stderrTail", () => {
  const stderr = "\n" + Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n\n";
  it("keeps the last six lines by default, without the blank ends", () => {
    expect(stderrTail(stderr)).toBe("line 5\nline 6\nline 7\nline 8\nline 9\nline 10");
  });
  it("takes a line count and a separator", () => {
    expect(stderrTail(stderr, 3, " ")).toBe("line 8 line 9 line 10");
    expect(stderrTail("only", 4)).toBe("only");
    expect(stderrTail("")).toBe("");
  });
});

describe("runFailure", () => {
  it("names what failed, the exit code, and the last 400 characters of stderr", () => {
    const err = runFailure("Scene scan", { code: 1, stderr: `${"x".repeat(500)}end\n` });
    expect(err).toBeInstanceOf(ScreencastError);
    expect(err.message).toBe(`Scene scan failed (exit 1): ${"x".repeat(397)}end`);
    expect(runFailure("ffprobe", { code: null, stderr: " no such file " }).message).toBe("ffprobe failed (exit null): no such file");
  });
});

describe("requireFilter (#500)", () => {
  it("names the filter, what it needs and where it was asked for, with the full-build hint", () => {
    // No build has this filter; with or without ffmpeg installed the probe says no.
    let err: unknown;
    try {
      requireFilter("no_such_filter_500", "libnothing", " for text");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ScreencastError);
    expect((err as Error).message).toBe("This ffmpeg has no no_such_filter_500 filter (it needs libnothing) for text.");
    expect((err as ScreencastError).hint).toBe(FULL_BUILD_HINT);
    expect(FULL_BUILD_HINT).toBe("Install a full ffmpeg build, e.g. `winget install Gyan.FFmpeg`.");
  });
});
