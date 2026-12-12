/**
 * Compiled PowerShell helpers are cached outside SCREENCAST_HOME, and no tool
 * output may land in that cache: a file there is loaded by every helper.
 */
import { describe, it, expect, afterEach } from "vitest";
import { join } from "node:path";
import { assertOutputAllowed, homeRoot, shimCacheDir } from "../utils/paths.js";
import { enumScript } from "../utils/windows.js";

const saved = { home: process.env.SCREENCAST_HOME, local: process.env.LOCALAPPDATA };
afterEach(() => {
  if (saved.home === undefined) delete process.env.SCREENCAST_HOME;
  else process.env.SCREENCAST_HOME = saved.home;
  if (saved.local === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = saved.local;
});

const inside = (p: string, dir: string) => p.toLowerCase().startsWith(dir.toLowerCase());

describe("shimCacheDir", () => {
  it("is outside SCREENCAST_HOME, wherever the home is", () => {
    process.env.SCREENCAST_HOME = join(process.cwd(), "some-workspace", ".screencast");
    expect(inside(shimCacheDir(), homeRoot())).toBe(false);
  });

  it("lives in the local app data folder", () => {
    process.env.LOCALAPPDATA = join(process.cwd(), "fake-local");
    expect(shimCacheDir()).toBe(join(process.cwd(), "fake-local", "screencast-mcp", "shim-cache"));
    process.env.LOCALAPPDATA = "relative\\path";
    expect(inside(shimCacheDir(), "relative")).toBe(false);
  });

  it("is where the helpers load compiled shims from", () => {
    expect(enumScript()).toContain(Buffer.from(shimCacheDir(), "utf8").toString("base64"));
  });
});

describe("assertOutputAllowed", () => {
  it("refuses an output inside the helper cache", () => {
    expect(() => assertOutputAllowed(join(shimCacheDir(), "WinShim-000000000000.dll"))).toThrow(/helper cache/);
  });
});
