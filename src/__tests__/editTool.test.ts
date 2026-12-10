/**
 * The shared edit-tool scaffold (#308): requireInput and editOutput, plus a
 * guard that tools use them instead of re-pasting the checks.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "sc-edittool-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { requireInput, requireAudio, requireSize, sourceVideo, editOutput, withWorkDir } = await import("../utils/editTool.js");

describe("requireInput", () => {
  let file: string;
  beforeAll(() => {
    file = join(home, "in.mp4");
    writeFileSync(file, "");
  });

  it("passes an existing file and names a missing one", () => {
    expect(() => requireInput(file)).not.toThrow();
    expect(() => requireInput(join(home, "nope.mp4"))).toThrow(/^Input file not found: .*nope\.mp4$/);
    expect(() => requireInput(join(home, "bg.png"), "Background image")).toThrow(/^Background image not found:/);
  });
});

describe("withWorkDir and requireSize (#500)", () => {
  it("hands over a fresh folder and removes it once the work is done", async () => {
    let seen = "";
    const out = await withWorkDir("test", async (work) => {
      seen = work;
      expect(existsSync(work)).toBe(true);
      writeFileSync(join(work, "f.txt"), "x");
      return 42;
    });
    expect(out).toBe(42);
    expect(seen).toMatch(/screencast-test-/);
    expect(existsSync(seen)).toBe(false);
  });

  it("removes the folder when the work throws, and passes the error on", async () => {
    let seen = "";
    await expect(
      withWorkDir("test", (work) => {
        seen = work;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(seen)).toBe(false);
  });

  it("returns a probed size, or says it could not be read", () => {
    expect(requireSize({ width: 640, height: 480 }, "a.mp4")).toEqual({ width: 640, height: 480 });
    expect(() => requireSize({ width: 640, height: null }, "a.mp4")).toThrow("Could not read the size of a.mp4.");
  });
});

describe("requireAudio (#489)", () => {
  it("names the input when it has no audio stream", () => {
    expect(() => requireAudio({ audioCodec: "aac" }, "a.mp4")).not.toThrow();
    expect(() => requireAudio({ audioCodec: null }, "a.mp4")).toThrow(/^Input has no audio stream: a\.mp4$/);
  });
});

describe("sourceVideo (#489)", () => {
  it("takes input, else the older video name", () => {
    expect(sourceVideo({ input: "a.mp4" })).toBe("a.mp4");
    expect(sourceVideo({ video: "b.mp4" })).toBe("b.mp4");
    expect(sourceVideo({ input: "a.mp4", video: "a.mp4" })).toBe("a.mp4");
  });
  it("refuses neither and two different paths", () => {
    expect(() => sourceVideo({})).toThrow(/Pass input/);
    expect(() => sourceVideo({ input: "a.mp4", video: "b.mp4" })).toThrow(/pass one/);
  });
});

describe("editOutput", () => {
  it("names a default output under the chosen folder", () => {
    expect(editOutput(undefined, "trim", ".mp4")).toMatch(/[\\/]edits[\\/]trim-.+\.mp4$/);
    expect(editOutput(undefined, "shot", ".png", { dir: "screenshots" })).toMatch(/[\\/]screenshots[\\/]shot-.+\.png$/);
  });

  it("refuses an H.264-incapable container unless told any container will do", () => {
    const webm = join(home, "out.webm");
    expect(() => editOutput(webm, "crop", ".mp4")).toThrow(/cannot hold/);
    expect(editOutput(webm, "concat", ".webm", { anyContainer: true })).toBe(webm);
  });
});

describe("tools use the shared scaffold (#308)", () => {
  const toolsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "tools");
  const files = readdirSync(toolsDir).filter((f) => f.endsWith(".ts"));

  it("no tool hand-rolls the input-exists check", () => {
    const offenders = files.filter((f) => /throw new ScreencastError\(`Input file not found/.test(readFileSync(join(toolsDir, f), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("no tool builds a default edit name by hand", () => {
    const offenders = files.filter((f) => /resolveOutput\(\s*[^,]+,\s*subdir\("edits"\)/.test(readFileSync(join(toolsDir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
