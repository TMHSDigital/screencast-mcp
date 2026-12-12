/**
 * Fragmented MP4 (FRAGMENTED_MP4: frag_keyframe+empty_moov) read box by box,
 * so a running recording can be copied in part (#572): the init segment
 * (ftyp, moov) and the fragments from a chosen time on, instead of the whole
 * file. Only box headers, the moov and each moof are read to plan it; the
 * media data is streamed range by range.
 */
import { open, type FileHandle } from "node:fs/promises";

export interface Fragment {
  /** Byte range of the moof and its mdat. */
  start: number;
  end: number;
  /** Where the moof ends (its mdat follows). */
  moofEnd: number;
  /** Decode time of the video track's first sample, in seconds. */
  t: number;
}

export interface FragmentLayout {
  /** Bytes [0, initEnd) hold ftyp and moov. */
  initEnd: number;
  /** Complete fragments (moof + mdat both within the file), in order. */
  fragments: Fragment[];
  /** Every track's timescale, by track id. */
  timescales: Map<number, number>;
}

interface Box {
  type: string;
  start: number;
  header: number;
  end: number;
}

async function readAt(fh: FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

/** The box at `pos`, or null past the end or on a malformed header. */
async function boxAt(fh: FileHandle, pos: number, size: number): Promise<Box | null> {
  if (pos + 8 > size) return null;
  const h = await readAt(fh, pos, 16);
  if (h.length < 8) return null;
  let len = h.readUInt32BE(0);
  const type = h.toString("latin1", 4, 8);
  let header = 8;
  if (len === 1) {
    if (h.length < 16) return null;
    len = Number(h.readBigUInt64BE(8));
    header = 16;
  } else if (len === 0) len = size - pos;
  if (len < header) return null;
  return { type, start: pos, header, end: pos + len };
}

/** Child boxes inside `buf` from `from` to its end. */
function children(buf: Buffer, from = 0): Array<{ type: string; body: Buffer }> {
  const out: Array<{ type: string; body: Buffer }> = [];
  let p = from;
  while (p + 8 <= buf.length) {
    let len = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    let header = 8;
    if (len === 1 && p + 16 <= buf.length) {
      len = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (len === 0) len = buf.length - p;
    if (len < header || p + len > buf.length) break;
    out.push({ type, body: buf.subarray(p + header, p + len) });
    p += len;
  }
  return out;
}

const child = (buf: Buffer, type: string) => children(buf).find((c) => c.type === type)?.body;

/** Every track's id and timescale from a moov box's body. */
export function trackTimescales(moov: Buffer): Map<number, number> {
  const out = new Map<number, number>();
  for (const trak of children(moov).filter((c) => c.type === "trak")) {
    const tkhd = child(trak.body, "tkhd");
    const mdia = child(trak.body, "mdia");
    const mdhd = mdia && child(mdia, "mdhd");
    if (!tkhd || !mdhd) continue;
    out.set(tkhd[0] === 1 ? tkhd.readUInt32BE(20) : tkhd.readUInt32BE(12), mdhd[0] === 1 ? mdhd.readUInt32BE(20) : mdhd.readUInt32BE(12));
  }
  return out;
}

/** The video track's id and timescale from a moov box's body. */
export function videoTrack(moov: Buffer): { id: number; timescale: number } | null {
  for (const trak of children(moov).filter((c) => c.type === "trak")) {
    const tkhd = child(trak.body, "tkhd");
    const mdia = child(trak.body, "mdia");
    const mdhd = mdia && child(mdia, "mdhd");
    const hdlr = mdia && child(mdia, "hdlr");
    if (!tkhd || !mdhd || !hdlr || hdlr.length < 12) continue;
    if (hdlr.toString("latin1", 8, 12) !== "vide") continue;
    const id = tkhd[0] === 1 ? tkhd.readUInt32BE(20) : tkhd.readUInt32BE(12);
    const timescale = mdhd[0] === 1 ? mdhd.readUInt32BE(20) : mdhd.readUInt32BE(12);
    if (timescale > 0) return { id, timescale };
  }
  return null;
}

/** The video track's decode time in a moof's body, in timescale units. */
export function fragmentTime(moof: Buffer, trackId: number): number | null {
  for (const traf of children(moof).filter((c) => c.type === "traf")) {
    const tfhd = child(traf.body, "tfhd");
    const tfdt = child(traf.body, "tfdt");
    if (!tfhd || !tfdt || tfhd.length < 8 || tfhd.readUInt32BE(4) !== trackId) continue;
    return tfdt[0] === 1 ? Number(tfdt.readBigUInt64BE(4)) : tfdt.readUInt32BE(4);
  }
  return null;
}

/** The init segment and the complete fragments of the first `size` bytes of
 * a fragmented MP4, or null when it is not laid out that way. */
export async function fragmentLayout(path: string, size: number): Promise<FragmentLayout | null> {
  const fh = await open(path, "r");
  try {
    let pos = 0;
    let moov: Buffer | null = null;
    let initEnd = -1;
    let track: { id: number; timescale: number } | null = null;
    const fragments: Fragment[] = [];
    let moof: { start: number; end: number; t: number } | null = null;
    for (;;) {
      const box = await boxAt(fh, pos, size);
      if (!box || box.end > size) break;
      if (box.type === "moov") {
        moov = await readAt(fh, box.start + box.header, box.end - box.start - box.header);
        track = videoTrack(moov);
      } else if (box.type === "moof") {
        if (initEnd < 0) initEnd = box.start;
        if (!track) return null;
        const t = fragmentTime(await readAt(fh, box.start + box.header, box.end - box.start - box.header), track.id);
        moof = t === null ? null : { start: box.start, end: box.end, t: t / track.timescale };
      } else if (box.type === "mdat" && moof) {
        fragments.push({ start: moof.start, end: box.end, moofEnd: moof.end, t: moof.t });
        moof = null;
      }
      pos = box.end;
    }
    if (!moov || !track || initEnd < 0) return null;
    return { initEnd, fragments, timescales: trackTimescales(moov) };
  } finally {
    await fh.close();
  }
}

/** Copy bytes [start, end) of `src` onto the end of `dest`, a chunk at a time. */
async function appendRange(src: FileHandle, dest: FileHandle, start: number, end: number): Promise<void> {
  const chunk = Buffer.alloc(Math.min(1 << 20, Math.max(1, end - start)));
  for (let p = start; p < end; ) {
    const { bytesRead } = await src.read(chunk, 0, Math.min(chunk.length, end - p), p);
    if (bytesRead === 0) break;
    await dest.write(chunk, 0, bytesRead);
    p += bytesRead;
  }
}

/** Every traf's tfdt in a moof body (offsets into it), to read or rewrite. */
function tfdtSlots(moof: Buffer, bodyAt: number): Array<{ track: number; at: number; wide: boolean }> {
  const out: Array<{ track: number; at: number; wide: boolean }> = [];
  // `moof` holds the whole box: its children start after the 8-byte header.
  let p = 8;
  while (p + 8 <= moof.length) {
    const len = moof.readUInt32BE(p);
    if (len < 8 || p + len > moof.length) break;
    if (moof.toString("latin1", p + 4, p + 8) === "traf") {
      let q = p + 8;
      let track = -1;
      let slot: { at: number; wide: boolean } | null = null;
      while (q + 8 <= p + len) {
        const l = moof.readUInt32BE(q);
        if (l < 8 || q + l > p + len) break;
        const type = moof.toString("latin1", q + 4, q + 8);
        if (type === "tfhd" && l >= 16) track = moof.readUInt32BE(q + 12);
        if (type === "tfdt") slot = { at: bodyAt + q + 12, wide: moof[q + 8] === 1 };
        q += l;
      }
      if (track >= 0 && slot) out.push({ track, ...slot });
    }
    p += len;
  }
  return out;
}

/**
 * Write the init segment and the fragments from index `first` on to `dest`,
 * with every track's decode times moved back by the first kept fragment's,
 * so the copy starts at 0 like a whole file. Returns that shift in seconds:
 * a time in the copy plus it is the time in the recording.
 */
export async function copyFragments(path: string, dest: string, layout: FragmentLayout, first: number): Promise<number> {
  const kept = layout.fragments.slice(first);
  const src = await open(path, "r");
  const out = await open(dest, "w");
  try {
    await appendRange(src, out, 0, layout.initEnd);
    if (kept.length === 0) return 0;
    // One shift for every track (the earliest first decode time), so audio
    // and video stay in step and no time goes below 0.
    const moofs = await Promise.all(kept.map((f) => readAt(src, f.start, f.moofEnd - f.start)));
    const firstTimes = tfdtSlots(moofs[0]!, 0).map((s) => {
      const v = s.wide ? Number(moofs[0]!.readBigUInt64BE(s.at)) : moofs[0]!.readUInt32BE(s.at);
      return v / (layout.timescales.get(s.track) ?? 1);
    });
    const shift = firstTimes.length > 0 ? Math.min(...firstTimes) : 0;
    for (const [k, f] of kept.entries()) {
      const moof = moofs[k]!;
      for (const s of tfdtSlots(moof, 0)) {
        const by = Math.floor(shift * (layout.timescales.get(s.track) ?? 1));
        if (s.wide) moof.writeBigUInt64BE(BigInt(Math.max(0, Number(moof.readBigUInt64BE(s.at)) - by)), s.at);
        else moof.writeUInt32BE(Math.max(0, moof.readUInt32BE(s.at) - by), s.at);
      }
      await out.write(moof);
      await appendRange(src, out, f.moofEnd, f.end);
    }
    return shift;
  } finally {
    await out.close();
    await src.close();
  }
}

/** The last fragment starting at or before `t` seconds (0 when none does). */
export function fragmentAt(fragments: readonly Fragment[], t: number): number {
  let i = 0;
  for (let k = 0; k < fragments.length; k++) if (fragments[k]!.t <= t + 1e-6) i = k;
  return i;
}
