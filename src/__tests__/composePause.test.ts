/** #591: a paused recording's gaps, from its parts' start times. */
import { describe, it, expect } from "vitest";
import { pauseGaps, pauseFillArgs } from "../tools/compose.js";

describe("pauseGaps / pauseFillArgs (#591)", () => {
  it("finds each pause on the video clock and its wall-clock length", () => {
    expect(pauseGaps([{ startMs: 1_000, durationSec: 2 }, { startMs: 5_000, durationSec: 1 }, { startMs: 6_000, durationSec: 3 }])).toEqual([{ atSec: 2, sec: 2 }]);
    expect(pauseGaps([{ startMs: 1_000, durationSec: 2 }])).toEqual([]);
  });
  it("holds the frame and pads the audio through each pause", () => {
    const g = pauseFillArgs("in.mp4", "out.mp4", [{ atSec: 2, sec: 2 }], true).join(" ");
    expect(g).toContain("[vi0]trim=start=0:end=2,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=2[v0]");
    expect(g).toContain("[ai0]atrim=start=0:end=2,asetpts=PTS-STARTPTS,apad=pad_dur=2[a0]");
    expect(g).toContain("[vi1]trim=start=2,setpts=PTS-STARTPTS[v1]");
    expect(g).toContain("[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]");
  });
});
