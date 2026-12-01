/** #426: audio mixing in the pipeline audio step. */
import { describe, it, expect } from "vitest";
import { channelsFilter, envelopeFilter, joinFadesFilter, mixInParts, muteFilter, offsetFilter } from "../utils/mix.js";
import { planPipeline, type PipelineStep } from "../utils/pipeline.js";

const SRC = { width: 640, height: 360, fps: 30, durationSec: 10, hasAudio: true };
const plan = (steps: PipelineStep[], audio = {}) => planPipeline("in.mp4", "out.mp4", steps, SRC, {}, "standard", { audio });
const graphOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? "";

describe("mix builders", () => {
  it("copies one channel to both, or mixes them", () => {
    expect(channelsFilter("left")).toBe("aformat=channel_layouts=stereo,pan=stereo|c0=c0|c1=c0");
    expect(channelsFilter("mix")).toContain("c0=0.5*c0+0.5*c1");
  });
  it("delays or advances the audio and keeps its length", () => {
    expect(offsetFilter(0.12, 10)).toBe("adelay=delays=120:all=1,apad,atrim=end=10");
    expect(offsetFilter(-0.5, null)).toBe("atrim=start=0.5,asetpts=PTS-STARTPTS");
  });
  it("ramps gain between keyframes in dB as a grouped sum", () => {
    expect(envelopeFilter([{ t: 30, gain: -6 }, { t: 0, gain: 0 }, { t: 32, gain: 0 }])).toBe(
      "volume=volume='pow(10,(0+-6*clip((t-0)/30,0,1)+6*clip((t-30)/2,0,1))/20)':eval=frame",
    );
    expect(envelopeFilter([{ t: 5, gain: 0 }, { t: 5, gain: -60 }])).toContain("-60*gte(t,5)");
  });
  it("mutes ranges and dips at cut joins", () => {
    expect(muteFilter([{ start: 1, end: 2 }])).toBe("volume=0:enable='between(t,1,2)'");
    expect(() => muteFilter([{ start: 2, end: 1 }])).toThrow(/after start/);
    expect(joinFadesFilter([])).toBeNull();
    expect(joinFadesFilter([3])).toBe("volume=volume='max(0,1-(max(0,1-abs(t-3)/0.01)))':eval=frame");
  });
  it("mixes extra files in, muting the main audio under a replacement", () => {
    const m = mixInParts({ add: [{ file: "whoosh.wav", at: 2, gain: -3 }], replace: { file: "vo.wav", start: 4, end: 6 } }, 1, 10, "p0")!;
    expect(m.inputs).toEqual(["-i", "whoosh.wav", "-i", "vo.wav"]);
    expect(m.fragment).toMatch(/^volume=0:enable='between\(t,4,6\)',aresample=48000/);
    expect(m.fragment).toContain("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=-3dB,adelay=delays=2000:all=1[p0m0]");
    expect(m.fragment).toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=2,adelay=delays=4000:all=1[p0m1]");
    expect(m.fragment).toMatch(/\[p0m\]\[p0m0\]\[p0m1\]amix=inputs=3:duration=first/);
    expect(mixInParts({}, 1, 10, "p0")).toBeNull();
  });
});

describe("pipeline audio step with mixing", () => {
  it("orders fixes, denoise, shaping, normalize, then mixing", () => {
    const p = plan(
      [{ op: "audio", channels: "left", denoise: "light", enhance: "voice", normalize: "youtube", add: [{ file: "fx.wav", at: 1 }] }],
      { 0: { floorDb: -60, loudness: { input_i: -30, input_tp: -5, input_lra: 3, input_thresh: -40, target_offset: 0 } } },
    );
    const g = graphOf(p.args);
    const order = ["pan=stereo", "afftdn", "highpass=f=80", "loudnorm", "amix"].map((k) => g.indexOf(k));
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]!))).toBe(true);
    expect(p.args).toContain("fx.wav");
  });
  it("accepts a mixing-only step and refuses a later probe that cannot hear the mix", () => {
    expect(plan([{ op: "audio", mute: [{ start: 1, end: 2 }] }]).summary).toEqual(["audio: mute 1 range(s)"]);
    expect(() => plan([{ op: "audio", add: [{ file: "a.wav", at: 0 }] }, { op: "audio", normalize: "youtube" }])).toThrow(
      /must come before the audio add\/replace in step 1/,
    );
    expect(() => plan([{ op: "audio" }])).toThrow(/at least one option/);
  });
});
