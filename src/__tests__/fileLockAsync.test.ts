/** A finished edit's rename over a held file waits without freezing the server (#580). */
import { describe, it, expect, vi } from "vitest";

const tries = vi.hoisted(() => ({ n: 0, failFirst: 3, code: "EBUSY" }));
vi.mock("node:fs/promises", async (orig) => ({
  ...(await orig<typeof import("node:fs/promises")>()),
  rename: async () => {
    tries.n++;
    if (tries.n <= tries.failFirst) throw Object.assign(new Error(`${tries.code}: resource busy`), { code: tries.code });
  },
}));

const { renameWithRetryAsync } = await import("../utils/fileLock.js");

describe("renameWithRetryAsync", () => {
  it("retries a sharing error while other work keeps running", async () => {
    tries.n = 0;
    tries.failFirst = 3;
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await renameWithRetryAsync("a", "b", 5_000);
    } finally {
      clearInterval(timer);
    }
    expect(tries.n).toBe(4);
    // The event loop ran between tries (a sync sleep would leave this at 0).
    expect(ticks).toBeGreaterThan(0);
  });

  it("gives up after the wait, and at once on other errors", async () => {
    tries.n = 0;
    tries.failFirst = 1_000;
    await expect(renameWithRetryAsync("a", "b", 50)).rejects.toThrow(/EBUSY/);
    tries.n = 0;
    tries.code = "ENOENT";
    await expect(renameWithRetryAsync("a", "b", 5_000)).rejects.toThrow(/ENOENT/);
    expect(tries.n).toBe(1);
  });
});
