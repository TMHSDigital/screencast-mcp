/** A shutdown keeps an edit that finished and is only waiting for its rename,
 * as runEditJob's message promises (#635). */
import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gate = vi.hoisted(() => ({ release: null as null | ((err: Error) => void) }));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  runFfmpeg: async (args: string[]) => {
    writeFileSync(args[args.length - 1]!, "finished edit");
    return { code: 0, stdout: "", stderr: "" };
  },
}));
vi.mock("../utils/fileLock.js", async (orig) => ({
  ...(await orig<typeof import("../utils/fileLock.js")>()),
  // The output is held open by a player: the rename keeps retrying.
  renameWithRetryAsync: () => new Promise<void>((_, reject) => (gate.release = reject)),
}));

import { abortEditJobs, runEditJob } from "../utils/jobs.js";

describe("shutdown during an edit's rename", () => {
  it("keeps the finished edit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-jobs-rename-"));
    try {
      const out = join(dir, "out.mp4");
      const job = runEditJob(["-i", "in.mp4", out], { output: out }).then(
        () => "resolved",
        (e: Error) => e.message,
      );
      for (let i = 0; i < 200 && !gate.release; i++) await new Promise((r) => setTimeout(r, 5));
      expect(gate.release).not.toBeNull();
      const aborting = abortEditJobs(50);
      gate.release!(new Error("EPERM"));
      await aborting;
      expect(await job).toMatch(/it is kept as/);
      const partial = readdirSync(dir).find((f) => f.includes(".partial."));
      expect(partial).toBeDefined();
      expect(readFileSync(join(dir, partial!), "utf8")).toBe("finished edit");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
