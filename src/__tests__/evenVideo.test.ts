/** #615: a yuv420p encode of a source-sized frame is cropped to even. */
import { describe, it, expect } from "vitest";
import { evenVideoArgs, EVEN_CROP } from "../utils/encode.js";

const tail = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "out.mp4"];

describe("evenVideoArgs (#615)", () => {
  it("adds a -vf crop before the codec when there is no filter", () => {
    expect(evenVideoArgs(["-y", "-i", "in.mp4", ...tail])).toEqual(["-y", "-i", "in.mp4", "-vf", EVEN_CROP, ...tail]);
  });
  it("appends to an existing -vf or -filter:v chain, once", () => {
    const a = evenVideoArgs(["-i", "in.mp4", "-filter:v", "setpts=PTS/2", ...tail]);
    expect(a[a.indexOf("-filter:v") + 1]).toBe(`setpts=PTS/2,${EVEN_CROP}`);
    expect(evenVideoArgs(a)).toEqual(a);
  });
  it("appends to the graph chain that ends in the one mapped label", () => {
    const a = evenVideoArgs(["-i", "a", "-i", "b", "-filter_complex", "[1:v]scale=10:-1[o];[0:v][o]overlay=0:0[v]", "-map", "[v]", "-map", "0:a?", ...tail]);
    expect(a[a.indexOf("-filter_complex") + 1]).toBe(`[1:v]scale=10:-1[o];[0:v][o]overlay=0:0,${EVEN_CROP}[v]`);
    expect(evenVideoArgs(a)).toEqual(a);
  });
  it("leaves multi-label graphs, copies, audio-only and non-4:2:0 runs alone", () => {
    for (const args of [
      ["-i", "a", "-filter_complex", "[0:v]null[v];[0:a]anull[a]", "-map", "[v]", "-map", "[a]", ...tail],
      ["-i", "a", "-filter_complex", "[0:a]anull[a]", "-map", "0:v", "-map", "[a]", ...tail],
      ["-i", "a", "-c:v", "copy", "-pix_fmt", "yuv420p", "o.mp4"],
      ["-i", "a", "-vn", "-c:a", "aac", "o.m4a"],
      ["-i", "a", "-c:v", "libx264", "-pix_fmt", "yuv444p", "o.mp4"],
    ]) {
      expect(evenVideoArgs(args)).toEqual(args);
    }
  });
});
