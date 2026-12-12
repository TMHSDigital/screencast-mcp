import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { findOnPath, resolveProgram, systemProgram } from "../utils/programs.js";
import { ffmpegBinaries } from "../utils/ffmpeg.js";
import { windowsLaunch } from "../setup.js";

const WIN = process.platform === "win32";
const exe = (name: string) => (WIN ? `${name}.exe` : name);

function program(dir: string, file: string): string {
  const p = join(dir, file);
  writeFileSync(p, WIN ? "" : "#!/bin/sh\n");
  if (!WIN) chmodSync(p, 0o755);
  return p;
}

let root: string;
let near: string;

/** A folder on the current directory's drive, so it can be named by a
 * relative PATH entry (path.relative across Windows drives is absolute). */
function nearCwd(name: string): string {
  const dir = join(near, name);
  mkdirSync(dir, { recursive: true });
  const rel = relative(process.cwd(), dir);
  expect(isAbsolute(rel)).toBe(false);
  return dir;
}
const saved = { PATH: process.env.PATH, FFMPEG_PATH: process.env.FFMPEG_PATH, FFPROBE_PATH: process.env.FFPROBE_PATH };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "programs-"));
  near = mkdtempSync(join(process.cwd(), "node_modules", ".programs-test-"));
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Retried: on Windows a scanner can hold a file open for a moment (ENOTEMPTY).
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(near, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("systemProgram", () => {
  it.skipIf(!WIN)("names Windows' own programs by their full path", () => {
    for (const name of ["powershell", "tasklist", "taskkill", "where", "rundll32", "explorer"] as const) {
      const p = systemProgram(name);
      expect(isAbsolute(p), name).toBe(true);
      expect(existsSync(p), p).toBe(true);
    }
  });
});

describe("findOnPath", () => {
  it("finds a program in an absolute PATH entry", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const p = program(bin, exe("tool"));
    process.env.PATH = bin;
    expect(findOnPath("tool")).toBe(p);
  });

  it("skips empty and relative PATH entries", () => {
    const here = nearCwd("here");
    program(here, exe("tool"));
    process.env.PATH = ["", ".", relative(process.cwd(), here)].join(delimiter);
    expect(findOnPath("tool")).toBeNull();
  });

  it("takes the first absolute entry that has it, after skipping relative ones", () => {
    const a = nearCwd("a");
    const b = join(root, "b");
    mkdirSync(b);
    program(a, exe("tool"));
    const want = program(b, exe("tool"));
    process.env.PATH = [relative(process.cwd(), a), b].join(delimiter);
    expect(findOnPath("tool")).toBe(want);
  });

  it.skipIf(!WIN)("finds .cmd shims only when asked", () => {
    program(root, "shim.cmd");
    process.env.PATH = root;
    expect(findOnPath("shim")).toBeNull();
    expect(findOnPath("shim", [".bat", ".cmd"])).toBe(join(root, "shim.cmd"));
  });
});

describe("resolveProgram", () => {
  it("uses a value with a folder as given, and looks a bare name up on PATH", () => {
    expect(resolveProgram("C:\\tools\\ffmpeg.exe")).toBe("C:\\tools\\ffmpeg.exe");
    expect(resolveProgram("./ffmpeg")).toBe("./ffmpeg");
    process.env.PATH = "";
    expect(resolveProgram("ffmpeg")).toBeNull();
  });
});

describe("ffmpegBinaries", () => {
  it("resolves to full paths from PATH, or null; never a bare name", () => {
    delete process.env.FFMPEG_PATH;
    delete process.env.FFPROBE_PATH;
    const ff = program(root, exe("ffmpeg"));
    process.env.PATH = root;
    expect(ffmpegBinaries()).toEqual({ ffmpeg: ff, ffprobe: null });
  });
});

describe.skipIf(!WIN)("setup's launcher", () => {
  it("runs an .exe directly and a .cmd shim through the shell by its full path", () => {
    program(root, "tool.exe");
    program(root, "shim.cmd");
    process.env.PATH = root;
    expect(windowsLaunch("tool", ["--version"])).toEqual({ file: join(root, "tool.exe"), line: "tool --version", shell: false });
    expect(windowsLaunch("shim", ["mcp", "get"])).toEqual({ file: join(root, "shim.cmd"), line: `"${join(root, "shim.cmd")}" mcp get`, shell: true });
  });

  it("does not find a program that is only in a relative PATH entry", () => {
    const here = nearCwd("here");
    program(here, "tool.exe");
    process.env.PATH = relative(process.cwd(), here);
    expect(windowsLaunch("tool", [])).toBeNull();
  });
});
