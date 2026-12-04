// QR decoding for tests (#434), with jsQR (a devDependency; not a test file).
import * as jsqr from "jsqr";

type Decode = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;

/** jsQR is a CommonJS bundle whose export is the function; depending on the
 * loader it arrives as the module, its default, or its default's default. */
function pick(m: unknown, depth = 0): Decode {
  if (typeof m === "function") return m as Decode;
  if (depth > 2 || typeof m !== "object" || m === null) throw new Error("jsQR did not load as a function.");
  return pick((m as { default?: unknown }).default, depth + 1);
}

const jsQR = pick(jsqr);

/** The text of the QR code in RGBA pixels, or null when none is found. */
export function decodeQr(rgba: Uint8Array, width: number, height: number): string | null {
  return jsQR(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height)?.data ?? null;
}
