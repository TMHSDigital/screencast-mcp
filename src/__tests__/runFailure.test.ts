/** The shared wording for a failed helper run (#501). */
import { describe, it, expect } from "vitest";
import { runFailure, stderrTail } from "../utils/ffmpeg.js";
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
