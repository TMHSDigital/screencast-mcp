import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { homeRoot, tempPath, resolveOutput, samePath, sequencePattern, stillOutput } from "../utils/paths.js";

describe("homeRoot (#488)", () => {
  it("trims SCREENCAST_HOME and makes it absolute", () => {
    const before = process.env.SCREENCAST_HOME;
    try {
      process.env.SCREENCAST_HOME = "  rel-home ";
      expect(homeRoot()).toBe(resolve("rel-home"));
      expect(isAbsolute(homeRoot())).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SCREENCAST_HOME;
      else process.env.SCREENCAST_HOME = before;
    }
  });
});

describe("tempPath", () => {
  it("returns a unique scratch path in the OS temp dir with the given suffix", () => {
    const a = tempPath(".txt");
    const b = tempPath(".txt");
    expect(a.startsWith(tmpdir())).toBe(true);
    expect(a.endsWith(".txt")).toBe(true);
    expect(a).toContain("screencast-");
    expect(a).not.toBe(b); // unique per call
  });
  it("works with no suffix", () => {
    expect(tempPath().startsWith(tmpdir())).toBe(true);
  });
});

describe("resolveOutput overwrite guard", () => {
  it("refuses a caller-supplied path that already exists", () => {
    const existing = join(tmpdir(), `sc-out-${Date.now()}.mp4`);
    writeFileSync(existing, "x");
    const saved = process.env.SCREENCAST_ALLOWED_DIRS;
    // Unconfined, replacing a file outside SCREENCAST_HOME is refused even
    // with overwrite; listing its folder allows it.
    process.env.SCREENCAST_ALLOWED_DIRS = tmpdir();
    try {
      expect(() => resolveOutput(existing, tmpdir(), "d.mp4")).toThrow(/overwrite/);
      expect(resolveOutput(existing, tmpdir(), "d.mp4", true)).toBe(existing);
    } finally {
      if (saved === undefined) delete process.env.SCREENCAST_ALLOWED_DIRS;
      else process.env.SCREENCAST_ALLOWED_DIRS = saved;
      rmSync(existing, { force: true });
    }
  });
  it("allows a caller-supplied path that does not exist yet", () => {
    const fresh = join(tmpdir(), `sc-out-${Date.now()}-missing.mp4`);
    expect(resolveOutput(fresh, tmpdir(), "d.mp4")).toBe(fresh);
  });
  it("creates a missing output folder, so ffmpeg can write into it (#440)", () => {
    const dir = join(tmpdir(), `sc-out-${Date.now()}-newdir`, "shots");
    try {
      const out = resolveOutput(join(dir, "shot.png"), tmpdir(), "d.png");
      expect(out).toBe(join(dir, "shot.png"));
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
  it("never guards auto-generated default names", () => {
    expect(resolveOutput(undefined, tmpdir(), "d.mp4")).toBe(join(tmpdir(), "d.mp4"));
    expect(resolveOutput("", tmpdir(), "d.mp4")).toBe(join(tmpdir(), "d.mp4"));
  });
});

describe("% in output paths (#238)", () => {
  it("escapes % in a sequence pattern's directory but not its counter", () => {
    expect(sequencePattern(join("C:", "50%1 speed"), "frame_%05d.png")).toBe(join("C:", "50%%1 speed", "frame_%05d.png"));
  });
  it("keeps a single still image's name literal", () => {
    expect(stillOutput("b%dx.png")).toEqual(["-update", "1", "b%dx.png"]);
    expect(stillOutput("shot.JPG")).toEqual(["-update", "1", "shot.JPG"]);
  });
  it("leaves non-image outputs alone", () => {
    expect(stillOutput("out.mp4")).toEqual(["out.mp4"]);
    // A .webp still goes through the same muxer, so it needs the same guard (#501).
    expect(stillOutput("50%done.webp")).toEqual(["-update", "1", "50%done.webp"]);
  });
});

describe("resolveOutput input-collision guard", () => {
  function withDir(fn: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "sc-samepath-"));
    const saved = process.env.SCREENCAST_ALLOWED_DIRS;
    process.env.SCREENCAST_ALLOWED_DIRS = dir;
    try {
      fn(dir);
    } finally {
      if (saved === undefined) delete process.env.SCREENCAST_ALLOWED_DIRS;
      else process.env.SCREENCAST_ALLOWED_DIRS = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("refuses output == input even with overwrite: true and suggests a new path", () => {
    withDir((dir) => {
      const inp = join(dir, "clip.mp4");
      writeFileSync(inp, "x");
      expect(() => resolveOutput(inp, dir, "d.mp4", false, [inp])).toThrow(/refusing to overwrite an input/i);
      let caught: unknown;
      try {
        resolveOutput(inp, dir, "d.mp4", true, [inp]);
      } catch (e) {
        caught = e;
      }
      expect((caught as Error).message).toMatch(/refusing to overwrite an input/i);
      expect((caught as { hint?: string }).hint).toMatch(/clip-edited\.mp4/);
      expect(resolveOutput(join(dir, "clip-edited.mp4"), dir, "d.mp4", true, [inp])).toBe(join(dir, "clip-edited.mp4"));
    });
  });

  it("catches symlinks (and directory junctions on Windows)", () => {
    withDir((dir) => {
      const realDir = join(dir, "real-folder");
      const linkDir = join(dir, "link-folder");
      mkdirSync(realDir);
      const target = join(realDir, "video.mp4");
      writeFileSync(target, "x");
      symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");

      const viaLink = join(linkDir, "video.mp4");
      expect(samePath(target, viaLink)).toBe(true);
      expect(() => resolveOutput(viaLink, dir, "d.mp4", true, [target])).toThrow(/refusing to overwrite an input/i);
      expect(() => resolveOutput(target, dir, "d.mp4", true, [viaLink])).toThrow(/refusing to overwrite an input/i);

      // File symlink when the OS allows creating one without elevation.
      const fileLink = join(dir, "file-link.mp4");
      try {
        symlinkSync(target, fileLink, "file");
      } catch {
        return;
      }
      expect(samePath(target, fileLink)).toBe(true);
      expect(() => resolveOutput(fileLink, dir, "d.mp4", true, [target])).toThrow(/refusing to overwrite an input/i);
    });
  });

  it.skipIf(process.platform !== "win32")("catches case differences, \\\\?\\ prefixes, and 8.3 short names on Windows", () => {
    withDir((dir) => {
      const longDir = join(dir, "Long Recording Folder");
      mkdirSync(longDir);
      const inp = join(longDir, "My Recording.mp4");
      writeFileSync(inp, "x");

      // Case difference
      const upper = inp.toUpperCase();
      expect(samePath(inp, upper)).toBe(true);
      expect(() => resolveOutput(upper, dir, "d.mp4", true, [inp])).toThrow(/refusing to overwrite an input/i);

      // \\?\ extended-length prefix
      const prefixed = `\\\\?\\${inp}`;
      expect(samePath(inp, prefixed)).toBe(true);
      expect(() => resolveOutput(prefixed, dir, "d.mp4", true, [inp])).toThrow(/refusing to overwrite an input/i);
      expect(() => resolveOutput(inp, dir, "d.mp4", true, [prefixed])).toThrow(/refusing to overwrite an input/i);

      // Non-existent path with \\?\ prefix
      const missing = join(dir, "missing.mp4");
      expect(samePath(missing, `\\\\?\\${missing}`)).toBe(true);

      // 8.3 short name (when 8.3 name generation is enabled on this volume)
      const res = spawnSync("cmd", ["/c", "for", "%I", "in", `("${inp}")`, "do", "@echo", "%~sI"], { encoding: "utf8" });
      const shortPath = res.stdout.trim();
      if (shortPath && shortPath.toLowerCase() !== inp.toLowerCase()) {
        expect(samePath(inp, shortPath)).toBe(true);
        expect(() => resolveOutput(shortPath, dir, "d.mp4", true, [inp])).toThrow(/refusing to overwrite an input/i);
        expect(() => resolveOutput(inp, dir, "d.mp4", true, [shortPath])).toThrow(/refusing to overwrite an input/i);
      }
    });
  });
});
