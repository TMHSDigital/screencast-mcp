/** #434: the in-repo QR encoder, checked by decoding what it draws with jsQR. */
import { describe, it, expect } from "vitest";
import { inflateSync } from "node:zlib";
import {
  contrastWithBlack,
  encodePng,
  encodeQr,
  luminance,
  parseRgb,
  placeQr,
  qrCapacity,
  qrNeedsPlate,
  qrPixels,
  qrSchema,
  MIN_QR_MODULE_PX,
  QR_QUIET_MODULES,
} from "../utils/qr.js";
import { decodeQr } from "./qrDecode.js";

/** A PNG written by encodePng, back to its RGBA pixels. */
function readPng(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const len = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect([...data.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
    } else if (type === "IDAT") idat.push(data);
    at += len + 12;
  }
  const rows = inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    expect(rows[y * (width * 4 + 1)]).toBe(0);
    rgba.set(rows.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  }
  return { width, height, rgba };
}

/** Clear pixels shown over a background color. */
function over(rgba: Uint8Array, bg: [number, number, number]): Uint8Array {
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3]! / 255;
    for (let k = 0; k < 3; k++) out[i + k] = Math.round(rgba[i + k]! * a + bg[k]! * (1 - a));
    out[i + 3] = 255;
  }
  return out;
}

/** A URL-like text of exactly `bytes` bytes. */
const filled = (bytes: number) => "https://example.com/".padEnd(bytes, "abcdefghij0123456789").slice(0, bytes);

describe("encodeQr", () => {
  it("picks the smallest version that holds the text", () => {
    expect(encodeQr("hi")).toMatchObject({ version: 1, size: 21 });
    expect(qrCapacity(1)).toBe(14);
    expect(qrCapacity(10)).toBe(213);
    expect(qrCapacity(40)).toBe(2331);
    expect(encodeQr(filled(14)).version).toBe(1);
    expect(encodeQr(filled(15)).version).toBe(2);
  });
  // 1: no alignment pattern; 7+: version bits; 10+: a 16-bit length and blocks
  // of two lengths; 32: the odd alignment spacing; 40: the largest.
  it.each([1, 2, 3, 5, 6, 7, 10, 14, 15, 20, 27, 32, 36, 40])("version %i decodes back to its text", (version) => {
    const text = filled(qrCapacity(version));
    const qr = encodeQr(text);
    expect(qr.version).toBe(version);
    const { side, rgba } = qrPixels(qr, 4, true);
    expect(decodeQr(rgba, side, side)).toBe(text);
  });
  it("encodes text as UTF-8", () => {
    const text = "Grüße aus Zürich: 東京 ✓ https://example.com/?q=a b&x=%20";
    const { side, rgba } = qrPixels(encodeQr(text), 5, true);
    expect(decodeQr(rgba, side, side)).toBe(text);
  });
  it("refuses text no QR code holds", () => {
    expect(() => encodeQr("x".repeat(2332))).toThrow(/too long: 2332 bytes/);
    expect(() => encodeQr("")).toThrow(/needs some text/);
    expect(qrSchema.safeParse({ text: "x".repeat(1001) }).success).toBe(false);
    expect(qrSchema.safeParse({ text: "https://example.com", position: "middle" }).success).toBe(false);
  });
});

describe("qrPixels and encodePng", () => {
  const qr = encodeQr("https://example.com/demo");

  it("keeps a four-module quiet zone, white on a plate and clear without one", () => {
    const px = 3;
    const quiet = QR_QUIET_MODULES * px;
    for (const plate of [true, false]) {
      const { side, rgba } = qrPixels(qr, px, plate);
      expect(side).toBe((qr.size + 8) * px);
      for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
          const inside = x >= quiet && x < side - quiet && y >= quiet && y < side - quiet;
          if (inside) continue;
          const i = (y * side + x) * 4;
          expect([...rgba.subarray(i, i + 4)]).toEqual(plate ? [255, 255, 255, 255] : [0, 0, 0, 0]);
        }
      }
      // The finder's corner module, just inside the quiet zone, is dark.
      const corner = (quiet * side + quiet) * 4;
      expect([...rgba.subarray(corner, corner + 4)]).toEqual([0, 0, 0, 255]);
    }
  });
  it("writes a PNG that reads back to the same pixels and decodes", () => {
    const { side, rgba } = qrPixels(qr, 4, true);
    const png = readPng(encodePng(side, side, rgba));
    expect([png.width, png.height]).toEqual([side, side]);
    expect(Buffer.from(png.rgba).equals(Buffer.from(rgba))).toBe(true);
    expect(decodeQr(png.rgba, side, side)).toBe("https://example.com/demo");
  });
  it("decodes without a plate on a light background", () => {
    const { side, rgba } = qrPixels(qr, 4, false);
    expect(decodeQr(over(rgba, [245, 240, 225]), side, side)).toBe("https://example.com/demo");
  });
});

describe("contrast against the background", () => {
  it("reads hex values and plain names", () => {
    expect(parseRgb("#1a2B3c")).toEqual([26, 43, 60]);
    expect(parseRgb("0xFFFFFF80")).toEqual([255, 255, 255]);
    expect(parseRgb("white@0.5")).toEqual([255, 255, 255]);
    expect(parseRgb("tomato")).toBeNull();
    expect(luminance([255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastWithBlack([255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastWithBlack([0, 0, 0])).toBe(1);
  });
  it("leaves the plate off only where black stays readable all the way", () => {
    expect(qrNeedsPlate(["white"])).toBe(false);
    expect(qrNeedsPlate(["#f5f0e1"])).toBe(false);
    expect(qrNeedsPlate(["#ffffff", "#ffe08a"])).toBe(false);
    expect(qrNeedsPlate(["black"])).toBe(true);
    expect(qrNeedsPlate(["#808080"])).toBe(true);
    // A gradient that ends dark, or one whose colour cannot be read.
    expect(qrNeedsPlate(["#ffffff", "#101020"])).toBe(true);
    expect(qrNeedsPlate(["tomato"])).toBe(true);
    // An image could be anything.
    expect(qrNeedsPlate(null)).toBe(true);
  });
});

describe("placeQr", () => {
  const card = { width: 1920, height: 1080 };
  const text = "https://example.com/demo";

  it("sizes to whole pixels per module, about 30% of the short side", () => {
    const q = placeQr({ text }, card, ["black"]);
    expect(q).toMatchObject({ version: 2, modules: 25, modulePx: 9, side: 297, plate: true });
    expect(readPng(q.png).width).toBe(297);
    // Bottom right, 65 px (6% of 1080) in from both edges.
    expect([q.x, q.y]).toEqual([1920 - 297 - 65, 1080 - 297 - 65]);
  });
  it("honours size and position", () => {
    const q = placeQr({ text, size: 400, position: "top-left" }, card, ["white"]);
    expect(q.modulePx).toBe(12);
    expect(q.side).toBe(396);
    expect(q.plate).toBe(false);
    expect([q.x, q.y]).toEqual([65, 65]);
    expect(placeQr({ text, position: "bottom" }, card, null)).toMatchObject({ x: Math.round((1920 - 297) / 2), y: 1080 - 297 - 65 });
    expect(placeQr({ text, position: "left" }, card, null)).toMatchObject({ x: 65, y: Math.round((1080 - 297) / 2) });
    expect(placeQr({ text, position: "top-right" }, card, null)).toMatchObject({ x: 1920 - 297 - 65, y: 65 });
  });
  it("never draws a module under three pixels", () => {
    const small = placeQr({ text }, { width: 320, height: 180 }, ["black"]);
    expect(small.modulePx).toBe(MIN_QR_MODULE_PX);
    expect(small.side).toBe(99);
    expect(small.x + small.side).toBeLessThanOrEqual(320);
    expect(small.y + small.side).toBeLessThanOrEqual(180);
    expect(() => placeQr({ text, size: 80 }, card, null)).toThrow(/too small to scan.*needs 99 px/);
    expect(() => placeQr({ text, size: 2000 }, card, null)).toThrow(/larger than the card/);
    expect(() => placeQr({ text: filled(300) }, { width: 160, height: 120 }, null)).toThrow(/does not fit a 160x120 card/);
  });
});
