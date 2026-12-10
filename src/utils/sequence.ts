/**
 * The timeline's one render (#417): main-track clips (video or stills, cut
 * in and out) joined by cuts or xfade transitions, overlay layers on upper
 * tracks, and audio tracks laid in at times (ducked under the main audio if
 * asked), as one ffmpeg filter graph. Pure: clips arrive resolved (lengths,
 * audio, any per-clip pipeline already rendered).
 */
import { ScreencastError } from "./errors.js";
import { audioNormalizeChain, videoNormalizeChain } from "./produce.js";
import { validateTransition } from "./validate.js";
import { layerSteps, type Layer, type LayerMedia } from "./layers.js";
import { r3 } from "./num.js";
import { DEFAULT_AUDIO_RATE } from "./encode.js";

export const MAX_CLIPS = 50;
export const MAX_AUDIO_TRACKS = 10;

export interface SeqClip {
  file: string;
  still: boolean;
  /** Where in the file the clip starts, and how long it runs. */
  in: number;
  len: number;
  hasAudio: boolean;
  gain?: number;
  mute?: boolean;
  /** Into this clip from the one before. */
  transition?: { type: string; duration: number };
}

export interface SeqAudio {
  file: string;
  at: number;
  in: number;
  len: number | null;
  gain?: number;
  duck?: boolean;
}

export interface SequencePlan {
  /** Everything before the encoder args: inputs, the graph, maps. */
  args: string[];
  durationSec: number;
  /** Where each clip starts in the result. */
  starts: number[];
  hasAudio: boolean;
  summary: string[];
}

export function planSequence(
  clips: readonly SeqClip[],
  layers: { layers: readonly Layer[]; media: readonly LayerMedia[] } | null,
  audio: readonly SeqAudio[],
  frame: { width: number; height: number; fps: number },
): SequencePlan {
  if (clips.length === 0) throw new ScreencastError("timeline needs at least one clip.");
  if (clips.length > MAX_CLIPS) throw new ScreencastError(`At most ${MAX_CLIPS} clips.`);
  if (audio.length > MAX_AUDIO_TRACKS) throw new ScreencastError(`At most ${MAX_AUDIO_TRACKS} audio tracks.`);
  const { width: W, height: H, fps } = frame;
  const vn = videoNormalizeChain(W, H, fps);
  const an = audioNormalizeChain(DEFAULT_AUDIO_RATE);
  const withAudio = clips.some((c) => c.hasAudio && !c.mute) || audio.length > 0;
  const inputs: string[] = [];
  const graph: string[] = [];
  const summary: string[] = [];
  clips.forEach((c, k) => {
    if (!(c.len > 0)) throw new ScreencastError(`clip ${k + 1}: its length is not positive.`);
    if (c.still) inputs.push("-loop", "1", "-framerate", String(fps), "-t", String(r3(c.len)), "-i", c.file);
    else inputs.push("-ss", String(r3(c.in)), "-t", String(r3(c.len)), "-i", c.file);
    graph.push(`[${k}:v]${vn},setpts=PTS-STARTPTS[cv${k}]`);
    if (!withAudio) return;
    if (c.hasAudio && !c.mute) {
      graph.push(`[${k}:a]${an},asetpts=PTS-STARTPTS,apad,atrim=duration=${r3(c.len)}${c.gain ? `,volume=${c.gain}dB` : ""}[ca${k}]`);
    } else {
      graph.push(`anullsrc=channel_layout=stereo:sample_rate=${DEFAULT_AUDIO_RATE},atrim=duration=${r3(c.len)}[ca${k}]`);
    }
  });
  // Join the main track in order: a cut concatenates; a transition overlaps.
  let v = "[cv0]";
  let a = "[ca0]";
  let L = clips[0]!.len;
  const starts = [0];
  summary.push(`clip 1: ${r3(clips[0]!.len)}s`);
  for (let m = 1; m < clips.length; m++) {
    const c = clips[m]!;
    const tr = c.transition;
    if (tr && tr.type !== "cut") {
      validateTransition(tr.type);
      const d = tr.duration;
      if (L <= d || c.len <= d) throw new ScreencastError(`clip ${m + 1}: the ${d}s ${tr.type} needs both clips longer than it.`);
      starts.push(r3(L - d));
      graph.push(`${v}[cv${m}]xfade=transition=${tr.type}:duration=${d}:offset=${r3(L - d)}[jv${m}]`);
      if (withAudio) graph.push(`${a}[ca${m}]acrossfade=d=${d}[ja${m}]`);
      L += c.len - d;
      summary.push(`clip ${m + 1}: ${r3(c.len)}s after a ${d}s ${tr.type}`);
    } else {
      starts.push(r3(L));
      graph.push(withAudio ? `${v}${a}[cv${m}][ca${m}]concat=n=2:v=1:a=1[jv${m}][ja${m}]` : `${v}[cv${m}]concat=n=2:v=1:a=0[jv${m}]`);
      L += c.len;
      summary.push(`clip ${m + 1}: ${r3(c.len)}s, cut`);
    }
    v = `[jv${m}]`;
    a = `[ja${m}]`;
  }
  let next = clips.length;
  if (layers && layers.layers.length > 0) {
    const lp = layerSteps(layers.layers, layers.media, frame, L, v, next, "u");
    inputs.push(...lp.inputs);
    graph.push(...lp.steps);
    next += layers.layers.length;
    v = lp.out;
    summary.push(lp.summary);
  }
  if (audio.length > 0) {
    const ducked = audio.filter((t) => t.duck).length;
    const mains = ducked > 0 ? Array.from({ length: ducked + 1 }, (_, i) => `[am${i}]`) : [a];
    if (ducked > 0) graph.push(`${a}asplit=${ducked + 1}${mains.join("")}`);
    const tracks: string[] = [];
    let dk = 1;
    audio.forEach((t, i) => {
      if (t.at >= L) throw new ScreencastError(`audio ${i + 1}: at ${t.at}s is past the end of the ${r3(L)}s timeline.`);
      inputs.push(...(t.in > 0 ? ["-ss", String(r3(t.in))] : []), ...(t.len !== null ? ["-t", String(r3(t.len))] : []), "-i", t.file);
      const chain = [an, "asetpts=PTS-STARTPTS", ...(t.gain ? [`volume=${t.gain}dB`] : []), ...(t.at > 0 ? [`adelay=delays=${Math.round(t.at * 1000)}:all=1`] : [])];
      graph.push(`[${next}:a]${chain.join(",")}[at${i}]`);
      if (t.duck) {
        // The track dips while the main audio is speaking.
        graph.push(`[at${i}]${mains[dk]}sidechaincompress=threshold=0.05:ratio=8:attack=20:release=400[atd${i}]`);
        tracks.push(`[atd${i}]`);
        dk++;
      } else tracks.push(`[at${i}]`);
      next++;
    });
    graph.push(`${mains[0]}${tracks.join("")}amix=inputs=${tracks.length + 1}:duration=first:dropout_transition=0:normalize=0[aout]`);
    a = "[aout]";
    summary.push(`${audio.length} audio track(s)${ducked > 0 ? `, ${ducked} ducked` : ""}`);
  }
  const args = ["-y", ...inputs, "-filter_complex", graph.join(";"), "-map", v, ...(withAudio ? ["-map", a] : []), "-t", String(r3(L))];
  return { args, durationSec: r3(L), starts, hasAudio: withAudio, summary };
}
