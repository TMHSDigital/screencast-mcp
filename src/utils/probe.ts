/**
 * ffprobe: the arguments to run it with and the parsing of what it prints
 * into MediaInfo. Pure (#501: split from media.ts).
 */
export interface MediaInfo {
  /** Container duration: the longest stream. */
  durationSec: number | null;
  /** The video stream's own duration (falls back to the container's), the
   * length to cut and crossfade on when audio and video differ (#205). */
  videoDurationSec: number | null;
  /** Display size: after the stream's rotation, which ffmpeg applies before
   * any filter, so it is the frame edits and redaction work on (#204). */
  width: number | null;
  height: number | null;
  /** Rotation in degrees the player applies, when the file carries one. */
  rotation?: number;
  /** Sample aspect ratio ("4:3"), only when pixels are not square. */
  sar?: string;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  format: string | null;
  sizeBytes: number | null;
  pixFmt: string | null;
  /** Video packets in the file, including any an edit list hides (#203). */
  videoFrames: number | null;
  sampleRate: number | null;
  channels: number | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  pix_fmt?: string;
  sample_aspect_ratio?: string;
  nb_frames?: string;
  sample_rate?: string;
  channels?: number;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number | string }>;
  tags?: { rotate?: string };
}

function numberOrNull(v: string | number | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

interface FfprobeJson {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string; size?: string };
}

/** Parse an `avg_frame_rate` / `r_frame_rate` rational ("30000/1001") to fps. */
export function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [num, den] = value.split("/");
  const n = Number(num);
  const d = den === undefined ? 1 : Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  if (n === 0) return null;
  return Math.round((n / d) * 1000) / 1000;
}

/** The display rotation of a video stream in degrees (display-matrix side
 * data, or the older `rotate` tag), or null. */
function streamRotation(video: FfprobeStream | undefined): number | null {
  const side = video?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation;
  const raw = side ?? video?.tags?.rotate;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.round(n) % 360 : null;
}

/** Reduce a parsed ffprobe JSON document to a flat MediaInfo. */
export function parseMediaInfo(probe: FfprobeJson): MediaInfo {
  const streams = probe.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = probe.format?.duration;
  const size = probe.format?.size;
  const durationSec = duration !== undefined ? Number(duration) : null;
  const rotation = streamRotation(video);
  // ffmpeg auto-rotates on decode, so a 90-degree file filters as height x width.
  const turned = rotation !== null && Math.abs(rotation) % 180 === 90;
  return {
    durationSec,
    videoDurationSec: video ? (numberOrNull(video.duration) ?? durationSec) : null,
    width: (turned ? video?.height : video?.width) ?? null,
    height: (turned ? video?.width : video?.height) ?? null,
    ...(rotation ? { rotation } : {}),
    ...(video?.sample_aspect_ratio && !["1:1", "0:1", "N/A"].includes(video.sample_aspect_ratio) ? { sar: video.sample_aspect_ratio } : {}),
    fps: parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate),
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    format: probe.format?.format_name ?? null,
    sizeBytes: size !== undefined ? Number(size) : null,
    pixFmt: video?.pix_fmt ?? null,
    videoFrames: numberOrNull(video?.nb_frames),
    sampleRate: numberOrNull(audio?.sample_rate),
    channels: audio?.channels ?? null,
  };
}

export function buildProbeArgs(input: string): string[] {
  return [
    "-v", "quiet",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    input,
  ];
}
