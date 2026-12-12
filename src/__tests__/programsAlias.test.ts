/** App Execution Aliases (winget from the Store) are found on PATH (#573). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { join } from "node:path";

const ALIAS_DIR = join("C:\\", "fake-windowsapps");
const ALIAS = join(ALIAS_DIR, "alias.exe");

vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const denied = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  return {
    ...real,
    // stat cannot open the reparse point; lstat sees the link.
    statSync: ((p: string, ...rest: unknown[]) => {
      if (p === ALIAS) throw denied();
      if (p.startsWith(ALIAS_DIR)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return (real.statSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof real.statSync,
    lstatSync: ((p: string, ...rest: unknown[]) => {
      if (p === ALIAS) return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
      return (real.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof real.lstatSync,
  };
});

const { findOnPath } = await import("../utils/programs.js");
const saved = process.env.PATH;
afterEach(() => {
  process.env.PATH = saved;
});

describe.runIf(process.platform === "win32")("findOnPath and app execution aliases", () => {
  it("finds an alias that stat refuses but lstat sees", () => {
    process.env.PATH = ALIAS_DIR;
    expect(findOnPath("alias")).toBe(ALIAS);
  });

  it("still finds nothing for a name that is not there", () => {
    process.env.PATH = ALIAS_DIR;
    expect(findOnPath("missing")).toBeNull();
  });
});
