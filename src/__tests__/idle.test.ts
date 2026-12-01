import { describe, it, expect } from "vitest";
import { argAfter } from "./testUtils.js";
import { buildIdleScanArgs, parseFreezes, parseSilences, intersect, cutsFor, buildCutIdleArgs, eventIdle } from "../utils/idle.js";

// What ffmpeg printed for a clip with a frozen, silent stretch from 2 s to 6 s.
const SCAN = `[Parsed_silencedetect_0 @ 0x1] silence_start: 1.999977
[Parsed_freezedetect_0 @ 0x2] lavfi.freezedetect.freeze_start: 2
[Parsed_silencedetect_0 @ 0x1] silence_end: 6.000023 | silence_duration: 4.000045
[Parsed_freezedetect_0 @ 0x2] lavfi.freezedetect.freeze_duration: 4
[Parsed_freezedetect_0 @ 0x2] lavfi.freezedetect.freeze_end: 6
[Parsed_freezedetect_0 @ 0x2] lavfi.freezedetect.freeze_start: 9.5`;

describe("cut_idle (#122)", () => {
  it("pairs freeze and silence markers, closing an open one at the end", () => {
    expect(parseFreezes(SCAN, 12)).toEqual([{ start: 2, end: 6 }, { start: 9.5, end: 12 }]);
    expect(parseSilences(SCAN, 12)).toEqual([{ start: 1.999977, end: 6.000023 }]);
  });

  it("counts a stretch as idle only where both video and audio are still", () => {
    expect(intersect(parseFreezes(SCAN, 12), parseSilences(SCAN, 12))).toEqual([{ start: 2, end: 6 }]);
    expect(intersect([{ start: 0, end: 5 }, { start: 8, end: 10 }], [{ start: 3, end: 9 }])).toEqual([
      { start: 3, end: 5 },
      { start: 8, end: 9 },
    ]);
  });

  it("keeps a pad at both edges and drops stretches that are too short", () => {
    expect(cutsFor([{ start: 2, end: 6 }, { start: 7, end: 8 }], 2, 0.4)).toEqual([{ start: 2.4, end: 5.6 }]);
    expect(cutsFor([{ start: 0, end: 2 }], 2, 1)).toEqual([]);
  });

  it("scans with freezedetect, plus silencedetect only when audio counts", () => {
    expect(buildIdleScanArgs("in.mp4", 2, true).join(" ")).toContain("-vf freezedetect=n=-60dB:d=2 -af silencedetect=n=-40dB:d=2");
    expect(buildIdleScanArgs("in.mp4", 2, false)).toContain("-an");
    expect(() => buildIdleScanArgs("in.mp4", 0, true)).toThrow();
  });

  it("drops the cut spans from video and audio with regenerated timestamps", () => {
    const a = buildCutIdleArgs("in.mp4", "o.mp4", [{ start: 2.4, end: 5.6 }, { start: 9, end: 10 }], true);
    expect(a[a.indexOf("-vf") + 1]).toBe(
      "select='not(between(t,2.4,5.6)+between(t,9,10))',setpts='(T-(clip(T-2.4,0,3.2)+clip(T-9,0,1)))/TB'",
    );
    expect(a[a.indexOf("-af") + 1]).toBe(
      "asetnsamples=n=256:p=0,aselect='not(between(t,2.4,5.6)+between(t,9,10))',asetpts=N/SR/TB," +
        // A 20 ms dip at each join, on the output clock (#426).
        "volume=volume='max(0,1-(max(0,1-abs(t-2.4)/0.01)+max(0,1-abs(t-5.8)/0.01)))':eval=frame",
    );
    expect(buildCutIdleArgs("in.mp4", "o.mp4", [{ start: 1, end: 2 }], false)).toContain("-an");
    expect(() => buildCutIdleArgs("in.mp4", "o.mp4", [], true)).toThrow(/Nothing to cut/);
  });

  it("groups a long cut list so ffmpeg can parse it (#225)", () => {
    const cuts = Array.from({ length: 150 }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }));
    const a = buildCutIdleArgs("in.mp4", "o.mp4", cuts, false);
    const vf = argAfter(a, "-vf");
    expect(vf.startsWith("select='not((between(t,0,1)+")).toBe(true);
  });
});

describe("cut_idle tolerance, ignore regions and event basis (#353)", () => {
  it("maps sensitivity to the freeze threshold and masks ignored regions first", () => {
    expect(argAfter(buildIdleScanArgs("in.mp4", 2, false), "-vf")).toBe("freezedetect=n=-60dB:d=2");
    const vf = argAfter(buildIdleScanArgs("in.mp4", 2, false, { sensitivity: "loose", ignoreRegions: [{ x: 10, y: 20, width: 30, height: 40 }] }), "-vf");
    expect(vf).toBe("drawbox=x=10:y=20:w=30:h=40:color=black:t=fill,freezedetect=n=-40dB:d=2");
  });

  it("finds stretches with no clicks, wheel or typing; moves do not count, a log gap does", () => {
    const events = [
      { t: 1, type: "down" },
      { t: 2, type: "move" },
      { t: 5, type: "typing", durationSec: 1 },
      { t: 9, type: "gap", durationSec: 2 },
    ];
    expect(eventIdle(events, 14, 2)).toEqual([{ start: 1, end: 5 }, { start: 6, end: 9 }, { start: 11, end: 14 }]);
    expect(eventIdle([], 3, 2)).toEqual([{ start: 0, end: 3 }]);
    expect(eventIdle(events, 14, 3.5)).toEqual([{ start: 1, end: 5 }]);
  });
});
