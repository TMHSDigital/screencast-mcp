/** A finished edit whose final rename fails is kept, not deleted (#458). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const renameMock = vi.hoisted(() => vi.fn());
vi.mock("../utils/fileLock.js", async (orig) => ({
  ...(await orig<typeof import("../utils/fileLock.js")>()),
  renameWithRetryAsync: renameMock,
}));
// "ffmpeg" writes the partial it is pointed at (the last argument).
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  runFfmpeg: async (args: string[]) => {
    writeFileSync(args.at(-1)!, "encoded");
  },
}));

import { runEditJob } from "../utils/jobs.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  renameMock.mockReset();
});

describe("runEditJob rename (#458)", () => {
  it("keeps the finished partial and names it when the rename fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-jobrename-"));
    dirs.push(dir);
    const out = join(dir, "out.mp4");
    renameMock.mockImplementation(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    });
    const err = (await runEditJob(["-y", "-i", "in.mp4", out], { output: out }).then(() => new Error("no error"), (e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    const partial = /kept as (.+?\.partial\.[0-9a-f]+\.mp4)/.exec(err.message)?.[1];
    expect(partial, err.message).toBeDefined();
    expect(existsSync(partial!)).toBe(true);
    expect(readFileSync(partial!, "utf8")).toBe("encoded");
    expect(existsSync(out)).toBe(false);
  });

  it("moves the partial onto the output when the rename works", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-jobrename-"));
    dirs.push(dir);
    const out = join(dir, "out.mp4");
    const real = await vi.importActual<typeof import("../utils/fileLock.js")>("../utils/fileLock.js");
    renameMock.mockImplementation((from: string, to: string, ms?: number) => real.renameWithRetryAsync(from, to, ms));
    await runEditJob(["-y", "-i", "in.mp4", out], { output: out });
    expect(readFileSync(out, "utf8")).toBe("encoded");
  });
});
