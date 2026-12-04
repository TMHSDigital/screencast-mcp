/**
 * QR codes for end cards (#434): a small encoder (byte mode, error correction
 * level M, versions 1-40, the standard's eight masks scored by its penalty
 * rules), a PNG writer for the result, and where it goes on a card. Nothing
 * here touches the network or needs a dependency. Pure.
 *
 * The code is always dark modules on a light ground, with the standard's
 * four-module quiet zone. On a background too dark or too busy for that (a
 * dark color, a gradient that gets dark, any image) the quiet zone and the
 * light modules are drawn as a white plate; on a light one they are left
 * clear, so the code sits on the card itself.
 */
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { ScreencastError } from "./errors.js";

export const QR_POSITIONS = ["bottom-right", "bottom-left", "bottom", "top-right", "top-left", "top", "left", "right"] as const;
export type QrPosition = (typeof QR_POSITIONS)[number];
export const MAX_QR_TEXT = 1000;
/** Light modules around the code, as the standard asks. */
export const QR_QUIET_MODULES = 4;
/** Below this a module does not survive video compression and a phone camera. */
export const MIN_QR_MODULE_PX = 3;
/** Black against the background must reach this contrast ratio to go without a plate. */
export const MIN_QR_CONTRAST = 7;

export const qrSchema = z
  .object({
    text: z.string().min(1).max(MAX_QR_TEXT),
    size: z.number().int().positive().optional(),
    position: z.enum(QR_POSITIONS).optional(),
  })
  .describe("QR code on the card; size in px.");

export interface QrOptions {
  text: string;
  size?: number;
  position?: QrPosition;
}

/** A QR symbol: `size` modules a side, `dark[y * size + x]` is 1 for a dark module. */
export interface QrCode {
  version: number;
  size: number;
  dark: Uint8Array;
}

// Error correction level M, by version (index 0 unused): check codewords per
// block, and how many blocks the data is split into.
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
/** Level M in the format bits. */
const FORMAT_LEVEL_M = 0;

/** Modules left for data and error correction once the function patterns are placed. */
function rawModules(ver: number): number {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}

const dataCodewords = (ver: number) => Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver]! * BLOCKS[ver]!;
/** Bits of the byte-mode length field. */
const countBits = (ver: number) => (ver <= 9 ? 8 : 16);

/** How many bytes of text fit in a version (byte mode, level M). */
export const qrCapacity = (ver: number): number => Math.floor((dataCodewords(ver) * 8 - 4 - countBits(ver)) / 8);

/** GF(2^8) product, modulo the QR polynomial x^8 + x^4 + x^3 + x^2 + 1. */
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** The Reed-Solomon generator polynomial of a degree (its leading 1 dropped). */
function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j]!, root);
      if (j + 1 < degree) out[j]! ^= out[j + 1]!;
    }
    root = gfMul(root, 2);
  }
  return out;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const out = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ out.shift()!;
    out.push(0);
    for (let i = 0; i < divisor.length; i++) out[i]! ^= gfMul(divisor[i]!, factor);
  }
  return out;
}

/** The text's bytes as data codewords: mode, length, bytes, terminator, padding. */
function dataBytes(bytes: Uint8Array, ver: number): number[] {
  const bits: number[] = [];
  const put = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits(ver));
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(ver) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((v, b) => (v << 1) | b, 0));
  return out;
}

/** Split into blocks, add each block's check codewords, and interleave. */
function withErrorCorrection(data: readonly number[], ver: number): number[] {
  const blocks = BLOCKS[ver]!;
  const eccLen = ECC_PER_BLOCK[ver]!;
  const raw = Math.floor(rawModules(ver) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const divisor = rsDivisor(eccLen);
  const parts: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < shortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    // A short block gets a slot that is skipped below, so every block is as long.
    if (i < shortBlocks) dat.push(0);
    parts.push([...dat, ...ecc]);
  }
  const out: number[] = [];
  for (let i = 0; i < parts[0]!.length; i++) {
    for (let j = 0; j < parts.length; j++) {
      if (i !== shortLen - eccLen || j >= shortBlocks) out.push(parts[j]![i]!);
    }
  }
  return out;
}

/** Centres of the alignment patterns along one axis. */
function alignmentCentres(ver: number): number[] {
  if (ver === 1) return [];
  const size = ver * 4 + 17;
  const count = Math.floor(ver / 7) + 2;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const FINDER_LIKE = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];

/** The standard's penalty score: long runs, 2x2 blocks, finder look-alikes, and an uneven dark share. */
function penalty(dark: Uint8Array, size: number): number {
  let score = 0;
  const at = (x: number, y: number) => dark[y * size + x]!;
  for (let pass = 0; pass < 2; pass++) {
    const get = pass === 0 ? at : (x: number, y: number) => at(y, x);
    for (let y = 0; y < size; y++) {
      let run = 1;
      for (let x = 1; x <= size; x++) {
        if (x < size && get(x, y) === get(x - 1, y)) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      for (let x = 0; x + FINDER_LIKE.length <= size; x++) {
        if (FINDER_LIKE.every((v, i) => get(x + i, y) === v) || FINDER_LIKE.every((v, i) => get(x + FINDER_LIKE.length - 1 - i, y) === v)) score += 40;
      }
    }
  }
  let total = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = at(x, y);
      total += c;
      if (x + 1 < size && y + 1 < size && c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) score += 3;
    }
  }
  const cells = size * size;
  return score + (Math.ceil(Math.abs(total * 20 - cells * 10) / cells) - 1) * 10;
}

/** Encode text as a QR symbol: the smallest version that holds its UTF-8 bytes at level M. */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) throw new ScreencastError("The QR code needs some text.");
  let ver = 1;
  while (ver <= 40 && qrCapacity(ver) < bytes.length) ver++;
  if (ver > 40) throw new ScreencastError(`The QR text is too long: ${bytes.length} bytes, and a QR code holds at most ${qrCapacity(40)}.`);

  const size = ver * 4 + 17;
  const dark = new Uint8Array(size * size);
  const fn = new Uint8Array(size * size);
  const set = (x: number, y: number, on: boolean) => {
    dark[y * size + x] = on ? 1 : 0;
    fn[y * size + x] = 1;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const [x, y] = [cx + dx, cy + dy];
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const centres = alignmentCentres(ver);
  const last = centres.length - 1;
  centres.forEach((cx, i) =>
    centres.forEach((cy, j) => {
      // Not on the three finders.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }),
  );
  const drawFormat = (mask: number) => {
    const data = (FORMAT_LEVEL_M << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const on = ((bits >>> i) & 1) === 1;
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, on);
      set(b, a, on);
    }
  }

  // The codewords, in the zigzag from the bottom right, two columns at a time.
  const words = withErrorCorrection(dataBytes(bytes, ver), ver);
  let n = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fn[y * size + x] && n < words.length * 8) {
          dark[y * size + x] = (words[n >>> 3]! >>> (7 - (n & 7))) & 1;
          n++;
        }
      }
    }
  }

  const flip = (mask: number) => {
    const m = MASKS[mask]!;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y * size + x] && m(x, y)) dark[y * size + x]! ^= 1;
  };
  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    drawFormat(mask);
    const score = penalty(dark, size);
    if (score < bestScore) [best, bestScore] = [mask, score];
    flip(mask);
  }
  flip(best);
  drawFormat(best);
  return { version: ver, size, dark };
}

/** Pixels (RGBA) of a symbol at `modulePx` per module, quiet zone included.
 * With a plate, light modules and the quiet zone are opaque white; without,
 * they are clear and only the dark modules are drawn. */
export function qrPixels(qr: QrCode, modulePx: number, plate: boolean): { side: number; rgba: Uint8Array } {
  const side = (qr.size + QR_QUIET_MODULES * 2) * modulePx;
  const rgba = new Uint8Array(side * side * 4);
  if (plate) rgba.fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.dark[y * qr.size + x]) continue;
      for (let py = 0; py < modulePx; py++) {
        const row = (y + QR_QUIET_MODULES) * modulePx + py;
        const from = (row * side + (x + QR_QUIET_MODULES) * modulePx) * 4;
        for (let i = from; i < from + modulePx * 4; i += 4) {
          rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
          rgba[i + 3] = 255;
        }
      }
    }
  }
  return { side, rgba };
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An 8-bit RGBA PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  // Each row starts with its filter type (0: none).
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array(0))]);
}

const NAMED: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
};

/** An ffmpeg color as RGB when it is a hex value or one of a few plain names; else null. */
export function parseRgb(color: string): [number, number, number] | null {
  const base = color.split("@")[0]!.toLowerCase();
  const named = NAMED[base];
  if (named) return named;
  const m = /^(?:#|0x)?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/.exec(base);
  return m ? [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)] : null;
}

/** WCAG relative luminance of an sRGB color, 0 (black) to 1 (white). */
export function luminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast ratio of the code's black modules against a color. */
export const contrastWithBlack = (rgb: readonly [number, number, number]): number => (luminance(rgb) + 0.05) / 0.05;

/** Whether the code needs its white plate on this background: `colors` are
 * the card's color, or a gradient's two ends (checked along the way too);
 * null is an image, which could be anything. A color that cannot be read
 * (an unusual name) gets the plate, the safe side. */
export function qrNeedsPlate(colors: readonly string[] | null): boolean {
  if (!colors || colors.length === 0) return true;
  const rgb = colors.map(parseRgb);
  if (rgb.some((c) => c === null)) return true;
  const [a, b] = [rgb[0]!, rgb.at(-1)!];
  for (let i = 0; i <= 8; i++) {
    const mix = a.map((v, k) => v + ((b[k]! - v) * i) / 8) as [number, number, number];
    if (contrastWithBlack(mix) < MIN_QR_CONTRAST) return true;
  }
  return false;
}

export interface QrPlacement {
  /** The picture to overlay, quiet zone included. */
  png: Buffer;
  /** Its side in pixels, and its top-left corner on the card. */
  side: number;
  x: number;
  y: number;
  modulePx: number;
  version: number;
  /** Modules a side, without the quiet zone. */
  modules: number;
  plate: boolean;
}

/** The QR for a card: sized to whole pixels per module (`size`, or about 30%
 * of the card's short side), placed with a margin, with a plate when the
 * background calls for one. */
export function placeQr(o: QrOptions, card: { width: number; height: number }, background: readonly string[] | null): QrPlacement {
  const qr = encodeQr(o.text);
  const cells = qr.size + QR_QUIET_MODULES * 2;
  const short = Math.min(card.width, card.height);
  const need = cells * MIN_QR_MODULE_PX;
  const hint = `this text makes ${qr.size} modules a side, which needs ${need} px with its quiet zone`;
  if (need > short) throw new ScreencastError(`The QR code does not fit a ${card.width}x${card.height} card: ${hint}.`, "Shorten the text (a short URL) or use a larger card.");
  if (o.size !== undefined && o.size > short) throw new ScreencastError(`qr size ${o.size} is larger than the card (${card.width}x${card.height}).`);
  if (o.size !== undefined && o.size < need) throw new ScreencastError(`qr size ${o.size} is too small to scan: ${hint}.`, `Use size ${need} or more, or shorten the text.`);
  const modulePx = Math.max(MIN_QR_MODULE_PX, Math.floor((o.size ?? short * 0.3) / cells));
  const plate = qrNeedsPlate(background);
  const { side, rgba } = qrPixels(qr, modulePx, plate);
  const margin = (dim: number) => Math.min(Math.max(8, Math.round(short * 0.06)), Math.floor((dim - side) / 2));
  const [mx, my] = [margin(card.width), margin(card.height)];
  const pos = o.position ?? "bottom-right";
  const x = pos.endsWith("left") ? mx : pos.endsWith("right") ? card.width - side - mx : Math.round((card.width - side) / 2);
  const y = pos.startsWith("top") ? my : pos.startsWith("bottom") ? card.height - side - my : Math.round((card.height - side) / 2);
  return { png: encodePng(side, side, rgba), side, x, y, modulePx, version: qr.version, modules: qr.size, plate };
}
