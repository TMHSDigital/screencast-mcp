/** An edit publishes its result onto the output only as its call was
 * allowed when it started: a file that appears there meanwhile is replaced
 * only with overwrite. ffmpeg is a stand-in that writes the partial. */
import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const during = vi.hoisted(() => ({ fn: null as null | (() => void) }));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  runFfmpeg: async (args: string[]) => {
    during.fn?.();
    writeFileSync(args[args.length - 1]!, "edit result");
    return { code: 0, stdout: "", stderr: "" };
  },
}));

const home = mkdtempSync(join(tmpdir(), "sc-publish-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { runEditJob } = await import("../utils/jobs.js");
const { resolveOutput } = await import("../utils/paths.js");

describe("publishing an edit", () => {
  it("does not replace a file that appeared at the output without overwrite", async () => {
    const out = resolveOutput("late.mp4", home, "x.mp4");
    during.fn = () => writeFileSync(out, "someone else's file");
    // The finished edit is kept as its partial file, and the error says so.
    await expect(runEditJob(["-i", "in.mp4", out], { output: out })).rejects.toThrow(/was not replaced.*kept as/s);
    expect(readFileSync(out, "utf8")).toBe("someone else's file");
    during.fn = null;
  });

  it("replaces it when the call passed overwrite", async () => {
    writeFileSync(join(home, "mine.mp4"), "old");
    const out = resolveOutput("mine.mp4", home, "x.mp4", true);
    await runEditJob(["-i", "in.mp4", out], { output: out });
    expect(readFileSync(out, "utf8")).toBe("edit result");
  });

  it("publishes a new output and leaves no partial", async () => {
    const out = resolveOutput("fresh.mp4", home, "x.mp4");
    await runEditJob(["-i", "in.mp4", out], { output: out });
    expect(readFileSync(out, "utf8")).toBe("edit result");
    expect(readdirSync(home).filter((f) => f.startsWith("fresh.partial."))).toEqual([]);
  });
});
