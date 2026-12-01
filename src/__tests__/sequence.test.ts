/** #417: the timeline's one-pass render plan. */
import { describe, it, expect } from "vitest";
import { planSequence, type SeqClip } from "../utils/sequence.js";

const FRAME = { width: 640, height: 360, fps: 30 };
const clip = (over: Partial<SeqClip> = {}): SeqClip => ({ file: "a.mp4", still: false, in: 0, len: 4, hasAudio: true, ...over });
const graph = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";

describe("planSequence", () => {
  it("cuts clips together, seeking each to its in point", () => {
    const p = planSequence([clip({ in: 2 }), clip({ file: "b.mp4", len: 3 })], null, [], FRAME);
    expect(p.args.slice(0, 8)).toEqual(["-y", "-ss", "2", "-t", "4", "-i", "a.mp4", "-ss"]);
    expect(graph(p.args)).toContain("[cv0][ca0][cv1][ca1]concat=n=2:v=1:a=1[jv1][ja1]");
    expect(p.starts).toEqual([0, 4]);
    expect(p.durationSec).toBe(7);
    expect(p.args.slice(-2)).toEqual(["-t", "7"]);
  });
  it("overlaps a transition and gives a silent clip matching silence", () => {
    const p = planSequence([clip(), clip({ file: "s.png", still: true, len: 3, hasAudio: false, transition: { type: "dissolve", duration: 1 } })], null, [], FRAME);
    const g = graph(p.args);
    expect(p.args).toContain("-loop");
    expect(g).toContain("anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=3[ca1]");
    expect(g).toContain("[cv0][cv1]xfade=transition=dissolve:duration=1:offset=3[jv1]");
    expect(g).toContain("[ca0][ca1]acrossfade=d=1[ja1]");
    expect(p.starts).toEqual([0, 3]);
    expect(p.durationSec).toBe(6);
  });
  it("refuses a transition longer than a clip, and a bad transition name", () => {
    expect(() => planSequence([clip({ len: 1 }), clip({ transition: { type: "fade", duration: 1 } })], null, [], FRAME)).toThrow(/longer than it/);
    expect(() => planSequence([clip(), clip({ transition: { type: "Fade;x", duration: 1 } })], null, [], FRAME)).toThrow(/Invalid transition/);
  });
  it("stays video-only when nothing has sound", () => {
    const p = planSequence([clip({ hasAudio: false })], null, [], FRAME);
    expect(graph(p.args)).not.toContain("ca0");
    expect(p.args).not.toContain("[ca0]");
    expect(p.hasAudio).toBe(false);
  });
  it("lays audio tracks at their times and ducks the ones that ask", () => {
    const p = planSequence([clip({ len: 10 })], null, [{ file: "m.mp3", at: 0, in: 0, len: null, gain: -12, duck: true }, { file: "fx.wav", at: 2.5, in: 1, len: 1 }], FRAME);
    const g = graph(p.args);
    expect(g).toContain("[ca0]asplit=2[am0][am1]");
    expect(g).toContain("[at0][am1]sidechaincompress");
    expect(g).toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,adelay=delays=2500:all=1[at1]");
    expect(g).toContain("[am0][atd0][at1]amix=inputs=3:duration=first");
    expect(p.args).toContain("fx.wav");
    expect(() => planSequence([clip()], null, [{ file: "x.wav", at: 9, in: 0, len: null }], FRAME)).toThrow(/past the end/);
  });
  it("puts overlay layers over the joined main track", () => {
    const p = planSequence([clip(), clip()], { layers: [{ file: "logo.png", x: 10, y: 10 }], media: [{ width: 100, height: 50, still: true }] }, [], FRAME);
    expect(graph(p.args)).toContain("[jv1][ul0]overlay=");
    expect(p.args.filter((a) => a === "-i")).toHaveLength(3);
  });
});
