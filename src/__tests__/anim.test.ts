import { describe, it, expect } from "vitest";
import { defined } from "./testUtils.js";
import { animLadder, nextLadderIndex, buildAnimArgs, buildAnimPaletteArgs } from "../utils/anim.js";

describe("animated export (#124)", () => {
  it("builds a GIF ladder that steps fps, width, and palette down", () => {
    const l = animLadder("gif", 12, 960);
    expect(l[0]).toEqual({ fps: 12, width: 960, colors: 256 });
    expect(l.at(-1)).toEqual({ fps: 4, width: 316, colors: 16 });
    for (const [i, step] of l.entries()) {
      if (i === 0) continue;
      expect(step.width).toBeLessThan(defined(l[i - 1]).width);
      expect(step.width % 2).toBe(0);
    }
  });

  it("builds a WebP ladder over quality instead of palette size", () => {
    const l = animLadder("webp", 12, 960);
    expect(l[0]).toEqual({ fps: 12, width: 960, quality: 75 });
    expect(l.every((s) => s.colors === undefined)).toBe(true);
  });

  it("skips ahead in proportion to how far over budget an attempt was", () => {
    expect(nextLadderIndex(0, 1_100_000, 1_000_000, 6)).toBe(1); // just over: one step
    expect(nextLadderIndex(0, 3_000_000, 1_000_000, 6)).toBe(2); // 3x over: two steps
    expect(nextLadderIndex(0, 119_000_000, 1_000_000, 6)).toBe(5); // never past the last step
    expect(nextLadderIndex(5, 9_000_000, 1_000_000, 6)).toBeNull(); // smallest step already tried
  });

  it("builds a GIF in two passes: a diff-stats palette PNG, then rectangle diffs onto it (#473)", () => {
    const s = { fps: 10, width: 640, colors: 128 };
    const clip = { start: 2, duration: 5 };
    const p = buildAnimPaletteArgs("in.mp4", "pal.png", s, clip);
    expect(p.slice(0, 6)).toEqual(["-y", "-ss", "2", "-t", "5", "-i"]);
    expect(p[p.indexOf("-vf") + 1]).toBe("fps=10,scale='min(640,iw)':-1:flags=lanczos,palettegen=stats_mode=diff:max_colors=128");
    expect(p.slice(-5)).toEqual(["-update", "1", "-frames:v", "1", "pal.png"]);
    const a = buildAnimArgs("in.mp4", "o.gif", "gif", s, clip, "pal.png");
    expect(a.slice(0, 8)).toEqual(["-y", "-ss", "2", "-t", "5", "-i", "in.mp4", "-i"]);
    expect(a[a.indexOf("-i", 7) + 1]).toBe("pal.png");
    // The same frames as the palette pass (never upscaled, #189), mapped onto it.
    expect(a[a.indexOf("-lavfi") + 1]).toBe("[0:v]fps=10,scale='min(640,iw)':-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle");
    expect(a.join(" ")).not.toContain("palettegen"); // no frame queue behind a one-command palette
    expect(a.at(-1)).toBe("o.gif");
    expect(() => buildAnimArgs("in.mp4", "o.gif", "gif", s)).toThrow(/palette/);
  });

  it("encodes WebP with libwebp_anim at the step's quality", () => {
    const a = buildAnimArgs("in.mp4", "o.webp", "webp", { fps: 12, width: 960, quality: 55 }).join(" ");
    expect(a).toContain("-c:v libwebp_anim -lossless 0 -q:v 55");
    expect(a).toContain("-loop 0");
  });

  it("rejects bad settings and clip windows", () => {
    expect(() => buildAnimArgs("i", "o.gif", "gif", { fps: 0, width: 640 })).toThrow();
    expect(() => buildAnimArgs("i", "o.gif", "gif", { fps: 10, width: 640 }, { duration: 0 })).toThrow(/duration/);
  });
});
