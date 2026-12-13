import { describe, expect, it, vi } from "vitest";

import { JOIN_SETTLE_MS, reconcileBoot, shutdown, START_SETTLE_MS, type ShutdownDeps } from "../serverLifecycle.js";
import type { SessionStore } from "../utils/sessions.js";

/** Fakes that record the order they run in. */
function fakeShutdownDeps(overrides: Partial<ShutdownDeps> = {}, active = ["a"]) {
  const calls: string[] = [];
  let down = false;
  const deps: ShutdownDeps = {
    isShuttingDown: () => down,
    markShuttingDown: () => {
      down = true;
    },
    abortEditJobs: vi.fn(async () => {
      calls.push("abortEditJobs");
      return 0;
    }),
    startsSettled: vi.fn(async () => {
      calls.push("startsSettled");
      return true;
    }),
    disarmAll: vi.fn(() => {
      calls.push("disarmAll");
    }),
    selfJoinsSettled: vi.fn(async () => {
      calls.push("selfJoinsSettled");
      return true;
    }),
    getStore: () => ({ activeIds: () => active }) as unknown as SessionStore,
    stopAll: vi.fn(async (_store, probe) => {
      calls.push("stopAll");
      await probe("x.mp4");
      return active;
    }),
    ffprobe: () => "ffprobe",
    probe: vi.fn(async () => 1.5),
    exit: vi.fn((code: number) => {
      calls.push(`exit:${code}`);
    }),
    log: vi.fn(),
    ...overrides,
  };
  return { deps, calls };
}

describe("shutdown (#396)", () => {
  it("aborts edits, settles starts, disarms, stops recordings, then exits", async () => {
    const { deps, calls } = fakeShutdownDeps();
    await shutdown("test", 0, deps);
    expect(calls).toEqual(["abortEditJobs", "startsSettled", "disarmAll", "stopAll", "selfJoinsSettled", "exit:0"]);
    expect(deps.startsSettled).toHaveBeenCalledWith(START_SETTLE_MS);
    expect(deps.probe).toHaveBeenCalledWith("x.mp4", "ffprobe");
  });

  it("waits for a join a recording started on its own, and says when it timed out (#636)", async () => {
    const { deps, calls } = fakeShutdownDeps({ selfJoinsSettled: vi.fn(async () => false) }, []);
    await shutdown("test", 0, deps);
    expect(deps.selfJoinsSettled).toHaveBeenCalledWith(JOIN_SETTLE_MS);
    expect(vi.mocked(deps.log).mock.calls.join(" ")).toMatch(/still being joined/);
    expect(calls.at(-1)).toBe("exit:0");
  });

  it("is idempotent: a second call does nothing", async () => {
    const { deps, calls } = fakeShutdownDeps();
    await shutdown("first", 0, deps);
    await shutdown("second", 1, deps);
    expect(calls.filter((c) => c.startsWith("exit"))).toEqual(["exit:0"]);
    expect(deps.abortEditJobs).toHaveBeenCalledTimes(1);
  });

  it("still exits with the given code when stopAll throws", async () => {
    const { deps, calls } = fakeShutdownDeps({
      stopAll: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await shutdown("crash", 1, deps);
    expect(calls.at(-1)).toBe("exit:1");
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("Shutdown cleanup failed: boom"));
  });

  it("still exits when cancelling edit jobs rejects", async () => {
    const { deps, calls } = fakeShutdownDeps({ abortEditJobs: vi.fn(async () => Promise.reject(new Error("nope"))) });
    await shutdown("test", 0, deps);
    expect(calls.at(-1)).toBe("exit:0");
  });

  it("stops recordings without a duration probe when ffprobe is missing", async () => {
    const { deps, calls } = fakeShutdownDeps({
      ffprobe: () => {
        throw new Error("ffmpeg not found");
      },
    });
    await shutdown("test", 0, deps);
    expect(calls).toContain("stopAll");
    expect(deps.probe).not.toHaveBeenCalled();
    expect(calls.at(-1)).toBe("exit:0");
  });

  it("skips stopAll when nothing is recording, and logs a start that did not settle", async () => {
    const { deps, calls } = fakeShutdownDeps({ startsSettled: vi.fn(async () => false) }, []);
    await shutdown("test", 0, deps);
    expect(calls).not.toContain("stopAll");
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("did not finish"));
    expect(calls.at(-1)).toBe("exit:0");
  });
});

describe("reconcileBoot (#396)", () => {
  it("runs the pin sweep and replay cleanup even when reaping fails", async () => {
    const sweepStalePins = vi.fn(async () => 2);
    const cleanupReplayDirs = vi.fn(() => 1);
    const log = vi.fn();
    await reconcileBoot(new Set(["s1"]), new Set(["r1"]), {
      reapOrphans: async () => {
        throw new Error("registry locked");
      },
      sweepStalePins,
      liveReplayDirs: () => ["live"],
      cleanupReplayDirs,
      log,
    });
    expect(sweepStalePins).toHaveBeenCalled();
    expect(cleanupReplayDirs).toHaveBeenCalledWith(["live"], new Set(["r1"]));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Orphan reaping skipped: registry locked"));
  });

  it("runs the replay cleanup when the pin sweep fails", async () => {
    const cleanupReplayDirs = vi.fn(() => 0);
    await reconcileBoot(null, new Set(["r1"]), {
      sweepStalePins: async () => {
        throw new Error("no powershell");
      },
      liveReplayDirs: () => [],
      cleanupReplayDirs,
      log: vi.fn(),
    });
    expect(cleanupReplayDirs).toHaveBeenCalled();
  });

  it("skips reaping without boot ids and cleanup without boot replay dirs", async () => {
    const reapOrphans = vi.fn(async () => []);
    const cleanupReplayDirs = vi.fn(() => 0);
    await reconcileBoot(new Set(), new Set(), {
      reapOrphans,
      sweepStalePins: async () => 0,
      liveReplayDirs: () => [],
      cleanupReplayDirs,
      log: vi.fn(),
    });
    expect(reapOrphans).not.toHaveBeenCalled();
    expect(cleanupReplayDirs).not.toHaveBeenCalled();
  });
});
