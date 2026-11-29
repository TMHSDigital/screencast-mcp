/**
 * prepareCapture restoring a minimized window target (#404): when two matches
 * are minimized, the one restored (moved to the bottom) is selected even
 * though the other minimized match is now above it. Consent comes before the
 * restore, and a restored window is minimized again (#387). Desktop and the
 * consent prompt are faked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RawWindow, WindowQuery } from "../utils/windows.js";

const win = (title: string, hwnd: number, minimized: boolean): RawWindow =>
  minimized
    ? { title, left: -32000, top: -32000, right: -31840, bottom: -31972, minimized, hwnd, exe: "explorer.exe" }
    : { title, left: 100, top: 100, right: 900, bottom: 700, minimized, hwnd, exe: "explorer.exe" };
const query = (windows: RawWindow[]): WindowQuery => ({ virtual: { x: 0, y: 0, w: 1920, h: 1080 }, windows });

let desktops: WindowQuery[] = [];
const restored: number[] = [];
const minimized: number[] = [];
const prompts: string[] = [];
let decline = false;

vi.mock("../utils/windows.js", async (orig) => ({
  ...(await orig<typeof import("../utils/windows.js")>()),
  getRawWindows: async () => desktops.shift()!,
}));
vi.mock("../utils/windowControl.js", async (orig) => ({
  ...(await orig<typeof import("../utils/windowControl.js")>()),
  restoreWindow: async (hwnd: number) => {
    restored.push(hwnd);
    return true;
  },
  minimizeWindow: async (hwnd: number) => {
    minimized.push(hwnd);
    return true;
  },
}));
vi.mock("../utils/consent.js", async (orig) => ({
  ...(await orig<typeof import("../utils/consent.js")>()),
  confirmCapture: async (_server: unknown, request: string) => {
    prompts.push(request);
    if (decline) throw new Error("declined");
  },
}));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  wgcAvailable: () => false,
}));

beforeEach(() => {
  restored.length = 0;
  minimized.length = 0;
  prompts.length = 0;
  decline = false;
});

const server = {} as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;

describe("prepareCapture restoring a minimized window (#404)", () => {
  it("selects the restored window when another minimized match is now above it", async () => {
    const { prepareCapture } = await import("../utils/resolveTarget.js");
    desktops = [
      query([win("Docs - Explorer", 1, true), win("Pics - Explorer", 2, true)]),
      // Window 1 was restored and moved behind everything: window 2 is now first.
      query([win("Pics - Explorer", 2, true), win("Docs - Explorer", 1, false)]),
    ];
    const prep = await prepareCapture("window:exe=explorer.exe", { mode: "still" });
    expect(restored).toEqual([1]);
    expect(prep.restored).toBe(true);
    expect(prep.resolved.window?.hwnd).toBe(1);
  });

  it("keeps the title match when the restored window is still the topmost match", async () => {
    const { prepareCapture } = await import("../utils/resolveTarget.js");
    desktops = [query([win("Docs - Explorer", 1, true)]), query([win("Docs - Explorer", 1, false)])];
    const prep = await prepareCapture("window:Docs", { mode: "still" });
    expect(prep.resolved.window?.hwnd).toBe(1);
    expect(prep.resolved.window?.matchKind).not.toBe("hwnd");
  });
});

describe("consent before restoring a minimized window (#387)", () => {
  it("asks first, saying the window will be restored, then restores; minimizeRestored minimizes it again", async () => {
    const { prepareWithConsent, minimizeRestored } = await import("../utils/resolveTarget.js");
    desktops = [query([win("Bank", 7, true)]), query([win("Bank", 7, false)])];
    const prep = await prepareWithConsent(server, "window:Bank", { mode: "still" }, (w) => `Capture ${w?.matchedTitle}?`);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^Capture Bank\? The window is minimized: it is restored/);
    expect(restored).toEqual([7]);
    await minimizeRestored(prep);
    expect(minimized).toEqual([7]);
  });

  it("declining leaves the window minimized", async () => {
    const { prepareWithConsent } = await import("../utils/resolveTarget.js");
    decline = true;
    desktops = [query([win("Bank", 7, true)])];
    await expect(prepareWithConsent(server, "window:Bank", { mode: "still" }, () => "Capture?")).rejects.toThrow("declined");
    expect(restored).toEqual([]);
    expect(minimized).toEqual([]);
  });

  it("a window that was not minimized is asked about once and never minimized", async () => {
    const { prepareWithConsent, minimizeRestored } = await import("../utils/resolveTarget.js");
    desktops = [query([win("Bank", 7, false)])];
    const prep = await prepareWithConsent(server, "window:Bank", { mode: "still" }, (w) => `Capture ${w?.matchedTitle}?`);
    expect(prompts).toEqual(["Capture Bank?"]);
    await minimizeRestored(prep);
    expect(minimized).toEqual([]);
  });
});
