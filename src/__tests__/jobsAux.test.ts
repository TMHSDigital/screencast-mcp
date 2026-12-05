/** The pipeline's extra passes run as tracked jobs (#487): progress within
 * their share, cancelled and then refused by shutdown. */
import { describe, it, expect, vi } from "vitest";

/** What the faked ffmpeg does: report progress, or wait to be aborted. */
const mode = vi.hoisted(() => ({ hang: false, calls: [] as string[][] }));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  runFfmpeg: async (args: string[], _timeout: number, opts: { signal?: AbortSignal; onStdout?: (s: string) => void }) => {
    mode.calls.push(args);
    if (mode.hang) {
      await new Promise<void>((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      return;
    }
    for (const us of [1_000_000, 2_000_000, 4_000_000]) opts.onStdout?.(`out_time_us=${us}\nprogress=continue\n`);
  },
}));

import { abortEditJobs, activeEditJobs, runAuxJob, type ToolExtra } from "../utils/jobs.js";

function fakeExtra(): { extra: ToolExtra; progress: number[] } {
  const progress: number[] = [];
  const extra = {
    signal: new AbortController().signal,
    _meta: { progressToken: "t" },
    sendNotification: async (n: { params: { progress: number } }) => void progress.push(n.params.progress),
  } as unknown as ToolExtra;
  return { extra, progress };
}

describe("runAuxJob (#487)", () => {
  it("runs with -progress and reports only its span of the progress", async () => {
    const { extra, progress } = fakeExtra();
    await runAuxJob(["-i", "in.mp4", "-f", "null", "-"], { durationSec: 4, extra, span: [0, 0.5] });
    expect(mode.calls.at(-1)!.slice(0, 3)).toEqual(["-progress", "pipe:1", "-nostats"]);
    expect(progress).toEqual([12, 25, 50]);
    expect(activeEditJobs()).toBe(0);
  });

  it("is cancelled by shutdown, and refused after it", async () => {
    mode.hang = true;
    const running = runAuxJob(["-i", "in.mp4", "-f", "null", "-"], { durationSec: 4 }).then(() => "done", (e: unknown) => (e as Error).message);
    await new Promise((r) => setTimeout(r, 20));
    expect(activeEditJobs()).toBe(1);
    expect(await abortEditJobs(1_000)).toBe(1);
    expect(await running).toBe("aborted");
    await expect(runAuxJob(["-f", "null", "-"], {})).rejects.toThrow(/shutting down/);
  });
});
