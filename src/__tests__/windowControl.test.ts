import { describe, it, expect } from "vitest";
import {
  chooseBackend,
  isOccluded,
  parsePinFile,
  pinScript,
  restoreScript,
  minimizeScript,
  unpinScript,
  type BackendChoiceInput,
} from "../utils/windowControl.js";
import { MinimizedWindowError, selectWindow, type RawWindow, type WindowQuery } from "../utils/windows.js";
import { nudgeScript } from "../utils/wgc.js";
import { runPowerShell } from "../utils/powershell.js";

const win = (hwnd: number, l: number, t: number, r: number, b: number, extra: Partial<RawWindow> = {}): RawWindow => ({
  title: `w${hwnd}`,
  left: l,
  top: t,
  right: r,
  bottom: b,
  minimized: false,
  hwnd,
  ...extra,
});
const q = (windows: RawWindow[]): WindowQuery => ({ virtual: { x: 0, y: 0, w: 3840, h: 1080 }, windows });

describe("isOccluded", () => {
  it("is true when a window above overlaps the target", () => {
    expect(isOccluded(q([win(1, 100, 100, 500, 500), win(2, 0, 0, 800, 600)]), 2)).toBe(true);
  });
  it("is false for the topmost window and for windows above that don't overlap", () => {
    expect(isOccluded(q([win(2, 0, 0, 800, 600), win(1, 100, 100, 500, 500)]), 2)).toBe(false);
    expect(isOccluded(q([win(1, 900, 0, 1200, 300), win(2, 0, 0, 800, 600)]), 2)).toBe(false);
  });
  it("ignores minimized and cloaked windows above, and edge-touching ones", () => {
    const above = [win(1, 0, 0, 800, 600, { minimized: true }), win(3, 0, 0, 800, 600, { cloaked: true }), win(4, 800, 0, 900, 600)];
    expect(isOccluded(q([...above, win(2, 0, 0, 800, 600)]), 2)).toBe(false);
  });
  it("is false for an unknown handle", () => {
    expect(isOccluded(q([win(1, 0, 0, 10, 10)]), 99)).toBe(false);
  });
});

describe("chooseBackend", () => {
  const base: BackendChoiceInput = { isWindow: true, wgcAvailable: true, wgcCompatible: true, occluded: false, mode: "record" };

  it("records a window with wgc when it can", () => {
    expect(chooseBackend(base)).toMatchObject({ backend: "wgc", pin: false });
  });
  it("falls back to the screen with a pin when wgc is missing or ruled out", () => {
    expect(chooseBackend({ ...base, wgcAvailable: false })).toMatchObject({ backend: "gdigrab", pin: true });
    const r = chooseBackend({ ...base, wgcCompatible: false });
    expect(r).toMatchObject({ backend: "gdigrab", pin: true });
    expect(r.note).toMatch(/option/);
  });
  it("alwaysOnTop: false never pins; true always pins on the screen backend", () => {
    expect(chooseBackend({ ...base, wgcAvailable: false, alwaysOnTop: false })).toMatchObject({ backend: "gdigrab", pin: false });
    expect(chooseBackend({ ...base, alwaysOnTop: true })).toMatchObject({ backend: "gdigrab", pin: true });
  });
  it("a still of an uncovered window stays on the fast screen grab", () => {
    expect(chooseBackend({ ...base, mode: "still" })).toEqual({ backend: "gdigrab", pin: false });
  });
  it("a still of a covered window uses wgc, else a pin", () => {
    expect(chooseBackend({ ...base, mode: "still", occluded: true })).toMatchObject({ backend: "wgc", pin: false });
    expect(chooseBackend({ ...base, mode: "still", occluded: true, wgcAvailable: false })).toMatchObject({ backend: "gdigrab", pin: true });
  });
  it("a named backend is kept; it pins only on alwaysOnTop: true and never for wgc", () => {
    expect(chooseBackend({ ...base, requested: "gdigrab" })).toEqual({ backend: "gdigrab", pin: false });
    expect(chooseBackend({ ...base, requested: "gdigrab", alwaysOnTop: true })).toEqual({ backend: "gdigrab", pin: true });
    expect(chooseBackend({ ...base, requested: "wgc", alwaysOnTop: true })).toEqual({ backend: "wgc", pin: false });
  });
  it("non-window targets never pin", () => {
    expect(chooseBackend({ ...base, isWindow: false, alwaysOnTop: true })).toEqual({ backend: "gdigrab", pin: false });
  });
});

describe("window control scripts", () => {
  it("restore shows without activating and sends the window to the bottom", () => {
    const s = restoreScript(4242);
    expect(s).toContain("ShowWindow($h,4)");
    expect(s).toContain("SetWindowPos($h,[IntPtr]1,");
    expect(s).toContain("[IntPtr]4242");
  });
  it("minimize hides a restored window again without activating anything (#387)", () => {
    const s = minimizeScript(4242);
    expect(s).toContain("ShowWindow($h,7)");
    expect(s).toContain("IsIconic($h)");
    expect(s).toContain("[IntPtr]4242");
  });
  it("pin keeps HWND_TOPMOST while the flag and server live, and unpins in finally", () => {
    const s = pinScript(77, 1234, "C:\\it's\\77-1234-0.pin");
    expect(s).toContain("Get-Process -Id 1234");
    expect(s).toContain("'C:\\it''s\\77-1234-0.pin'");
    expect(s).toContain("SetWindowPos($h,[IntPtr](-1)");
    expect(s).toMatch(/finally\{.*\[IntPtr\]\(-2\)/);
    expect(s).toContain("'already';exit");
  });
  it("unpin drops HWND_TOPMOST", () => {
    expect(unpinScript(5)).toContain("[IntPtr](-2)");
  });
  it("nudge restores a minimized window only when asked", () => {
    expect(nudgeScript(9, 200, 1)).not.toContain("'restored'");
    expect(nudgeScript(9, 200, 1, true)).toContain("'restored'");
  });
});

describe("parsePinFile", () => {
  it("reads the window and server from a flag file name", () => {
    expect(parsePinFile("4242-1234-a.pin")).toEqual({ hwnd: 4242, serverPid: 1234 });
    expect(parsePinFile("junk.txt")).toBeNull();
  });
});

describe("MinimizedWindowError", () => {
  it("carries the minimized window's handle", () => {
    try {
      selectWindow(q([win(7, -32000, -32000, -31840, -31970, { minimized: true })]), "w7");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(MinimizedWindowError);
      expect((err as MinimizedWindowError).hwnd).toBe(7);
    }
  });
});

describe("pinScript quoting (#533)", () => {
  // PowerShell ends a single-quoted string at ' and at U+2018 to U+201B.
  const path = "C:\\Users\\O\u2019Brien \u2018x\u201A\u201B 'q'\\screencast\\pins\\1.pin";
  const literal = (script: string) => /^\$f=(.*)$/m.exec(script)?.[1] ?? "";

  it("doubles every PowerShell single-quote character in the flag path", () => {
    const lit = literal(pinScript(1, 2, path));
    expect(lit.startsWith("'") && lit.endsWith("'")).toBe(true);
    const inner = lit.slice(1, -1);
    // Each quote character appears only in doubled pairs.
    expect(inner.replace(/(['\u2018-\u201B])\1/g, "")).not.toMatch(/['\u2018-\u201B]/);
  });

  it.skipIf(process.platform !== "win32")("reads back as the same path in PowerShell", async () => {
    const out = await runPowerShell(`$f=${literal(pinScript(1, 2, path))}\n[Console]::Out.Write($f)`, "psQuote check");
    expect(out).toBe(path);
  }, 30_000);
});
