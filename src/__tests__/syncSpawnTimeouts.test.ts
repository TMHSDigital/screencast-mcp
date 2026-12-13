/** #603: the synchronous process checks are bounded, and a timeout reads as
 * "not verified" (never kill, binary not working). */
import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: Array<{ cmd: string; opts: { timeout?: number } }> = [];
let result: { status: number | null; stdout?: string; error?: Error } = { status: 0, stdout: "" };
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (cmd: string, _args: string[], opts: { timeout?: number }) => {
      calls.push({ cmd, opts });
      return result;
    },
  };
});

const { isRecorderProcess, killPid } = await import("../utils/processes.js");
const { binaryWorks } = await import("../utils/ffmpeg.js");

const timedOut = { status: null, error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) };

describe("bounded synchronous spawns (#603)", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("binaryWorks passes a timeout and is false when it fires", () => {
    result = timedOut;
    expect(binaryWorks("ffmpeg")).toBe(false);
    expect(calls[0]?.opts.timeout).toBeGreaterThan(0);
    result = { status: 0 };
    expect(binaryWorks("ffmpeg")).toBe(true);
  });

  it.runIf(process.platform === "win32")("isRecorderProcess and killPid pass a timeout; a timed-out check never says yes", () => {
    result = timedOut;
    expect(isRecorderProcess(1234, "ffmpeg.exe")).toBe(false);
    killPid(1234);
    expect(calls.map((c) => c.opts.timeout)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(calls.every((c) => (c.opts.timeout ?? 0) > 0)).toBe(true);
  });
});
