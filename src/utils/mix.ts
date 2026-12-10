/**
 * Audio mixing for the pipeline `audio` step (#426): a voice-enhance chain,
 * channel fixes for a one-sided mic, an A/V sync offset, a gain envelope,
 * muted ranges, and extra files mixed in (`add`) or swapped in for a range
 * (`replace`). Pure builders.
 */
import { z } from "zod";
import { ScreencastError } from "./errors.js";
import { sumExpr } from "./expr.js";
import { audioNormalizeChain } from "./produce.js";
import { DEFAULT_AUDIO_RATE } from "./encode.js";

const n4 = (v: number) => Number(v.toFixed(4));
const range = z.object({ start: z.number().nonnegative(), end: z.number().positive() });

export const audioMixFields = {
  enhance: z.literal("voice").optional(),
  channels: z.enum(["left", "right", "mix"]).optional().describe("left/right: copy that channel to both."),
  offset: z.number().min(-10).max(10).optional().describe("Seconds; positive delays the audio."),
  volume: z
    .array(z.object({ t: z.number().nonnegative(), gain: z.number().min(-60).max(24) }))
    .min(1)
    .max(50)
    .optional()
    .describe("Gain keyframes in dB, ramped between."),
  mute: z.array(range).min(1).max(50).optional(),
  replace: z.object({ file: z.string().min(1), start: z.number().nonnegative().optional(), end: z.number().positive().optional() }).optional(),
  add: z
    .array(z.object({ file: z.string().min(1), at: z.number().nonnegative(), gain: z.number().min(-60).max(24).optional() }))
    .min(1)
    .max(10)
    .optional(),
};

export interface AudioMixOptions {
  enhance?: "voice";
  channels?: "left" | "right" | "mix";
  offset?: number;
  volume?: Array<{ t: number; gain: number }>;
  mute?: Array<{ start: number; end: number }>;
  replace?: { file: string; start?: number; end?: number };
  add?: Array<{ file: string; at: number; gain?: number }>;
}

/** High-pass, de-mud, presence, de-ess, and gentle compression for speech. */
export const VOICE_ENHANCE =
  "highpass=f=80,equalizer=f=250:t=q:w=1:g=-2,equalizer=f=4000:t=q:w=1.2:g=3,deesser=i=0.4," +
  "acompressor=threshold=0.1:ratio=3:attack=10:release=150:makeup=2";

export function channelsFilter(c: "left" | "right" | "mix"): string {
  const up = "aformat=channel_layouts=stereo";
  if (c === "left") return `${up},pan=stereo|c0=c0|c1=c0`;
  if (c === "right") return `${up},pan=stereo|c0=c1|c1=c1`;
  return `${up},pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1`;
}

/** Shift the audio against the picture, keeping it `dur` long. */
export function offsetFilter(offset: number, dur: number | null): string {
  const f = offset > 0 ? `adelay=delays=${Math.round(offset * 1000)}:all=1` : `atrim=start=${n4(-offset)},asetpts=PTS-STARTPTS`;
  return dur === null ? f : `${f},apad,atrim=end=${n4(dur)}`;
}

/** Gain in dB at time t, linear between keyframes and held outside them,
 * as a grouped sum (no deep nesting), then made a volume factor. */
export function envelopeFilter(points: Array<{ t: number; gain: number }>): string {
  const p = [...points].sort((a, b) => a.t - b.t);
  const terms = [String(p[0]!.gain)];
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1]!;
    const b = p[i]!;
    const step = n4(b.gain - a.gain);
    if (step === 0) continue;
    const span = b.t - a.t;
    terms.push(span <= 0 ? `${step}*gte(t,${b.t})` : `${step}*clip((t-${a.t})/${n4(span)},0,1)`);
  }
  return `volume=volume='pow(10,(${sumExpr(terms)})/20)':eval=frame`;
}

export function muteFilter(ranges: Array<{ start: number; end: number }>): string {
  for (const r of ranges) if (!(r.end > r.start)) throw new ScreencastError(`mute range ${r.start}-${r.end}s: end must be after start.`);
  return `volume=0:enable='${sumExpr(ranges.map((r) => `between(t,${r.start},${r.end})`))}'`;
}

/**
 * Short dips to silence at each join a cut leaves (#426), so the audio does
 * not click where two pieces meet. `joins` are output times.
 */
export function joinFadesFilter(joins: number[], halfSec = 0.01): string | null {
  if (joins.length === 0) return null;
  const terms = joins.map((j) => `max(0,1-abs(t-${n4(j)})/${halfSec})`);
  return `volume=volume='max(0,1-(${sumExpr(terms)}))':eval=frame`;
}

/** The audio step's in-place filters (no extra inputs), in order. */
export function mixFilters(o: AudioMixOptions, dur: number | null): { filters: string[]; did: string[] } {
  const f: string[] = [];
  const did: string[] = [];
  if (o.channels) {
    f.push(channelsFilter(o.channels));
    did.push(`channels ${o.channels}`);
  }
  if (o.offset) {
    f.push(offsetFilter(o.offset, dur));
    did.push(`offset ${o.offset}s`);
  }
  if (o.enhance === "voice") {
    f.push(VOICE_ENHANCE);
    did.push("voice enhance");
  }
  if (o.mute) {
    f.push(muteFilter(o.mute));
    did.push(`mute ${o.mute.length} range(s)`);
  }
  if (o.volume) {
    f.push(envelopeFilter(o.volume));
    did.push(`volume ${o.volume.length} keyframe(s)`);
  }
  return { filters: f, did };
}

/**
 * Files laid over the audio (`add`) or in place of it for a range
 * (`replace`): one fragment that takes extra inputs from `firstInput` on,
 * and mixes them into the current audio without changing its length.
 */
export function mixInParts(
  o: Pick<AudioMixOptions, "add" | "replace">,
  firstInput: number,
  dur: number | null,
  tag: string,
): { fragment: string; inputs: string[]; did: string[] } | null {
  const layers: Array<{ file: string; at: number; gain?: number; len?: number }> = [...(o.add ?? [])];
  const pre: string[] = [];
  const did: string[] = [];
  if (o.replace) {
    const start = o.replace.start ?? 0;
    const end = o.replace.end ?? dur ?? undefined;
    if (end !== undefined && !(end > start)) throw new ScreencastError("replace: end must be after start.");
    pre.push(end === undefined ? "volume=0" : `volume=0:enable='between(t,${start},${end})'`);
    layers.push({ file: o.replace.file, at: start, ...(end !== undefined && { len: n4(end - start) }) });
    did.push(`replace ${start}-${end ?? "end"}s`);
  }
  if (o.add) did.push(`add ${o.add.length} file(s)`);
  if (layers.length === 0) return null;
  const inputs: string[] = [];
  const parts: string[] = [];
  const labels: string[] = [];
  layers.forEach((l, k) => {
    inputs.push("-i", l.file);
    const chain = [audioNormalizeChain(DEFAULT_AUDIO_RATE)];
    if (l.len !== undefined) chain.push(`atrim=duration=${l.len}`);
    if (l.gain) chain.push(`volume=${l.gain}dB`);
    if (l.at > 0) chain.push(`adelay=delays=${Math.round(l.at * 1000)}:all=1`);
    parts.push(`[${firstInput + k}:a]${chain.join(",")}[${tag}m${k}]`);
    labels.push(`[${tag}m${k}]`);
  });
  const head = [...pre, audioNormalizeChain(DEFAULT_AUDIO_RATE)].join(",");
  const fragment =
    `${head}[${tag}m];${parts.join(";")};` +
    `[${tag}m]${labels.join("")}amix=inputs=${layers.length + 1}:duration=first:dropout_transition=0:normalize=0`;
  return { fragment, inputs, did };
}
