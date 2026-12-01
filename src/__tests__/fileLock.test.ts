/**
 * The registry lock's failure paths (#409): a stuck lock fails fast instead of
 * blocking the server for 15 s, and a lock whose content cannot be written
 * is closed and removed instead of left empty.
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failFdWrites = false;
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      if (failFdWrites && typeof args[0] === "number") {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return real.writeFileSync(...args);
    },
  };
});

const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { withRegistryLock, LOCK_STUCK_MS, LOCK_WAIT_MS } = await import("../utils/fileLock.js");

const dir = mkdtempSync(join(tmpdir(), "filelock-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("withRegistryLock failure paths (#409)", () => {
  it("removes the lock when writing its content fails", () => {
    const registry = join(dir, "full.json");
    failFdWrites = true;
    try {
      expect(() => withRegistryLock(registry, () => "ran")).toThrow(/Could not lock the session registry.*ENOSPC/);
    } finally {
      failFdWrites = false;
    }
    expect(existsSync(`${registry}.lock`)).toBe(false);
    // The next write takes the lock at once.
    expect(withRegistryLock(registry, () => "ran", 50)).toBe("ran");
  });

  it("gives up on a lock that sits unchanged, long before the queue budget", () => {
    expect(LOCK_STUCK_MS).toBeLessThan(LOCK_WAIT_MS);
    const registry = join(dir, "busy.json");
    // This process is alive and the lock is fresh, so it is not stale: a
    // recycled pid looks just like this.
    writeFileSync(`${registry}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), nonce: "x" }));
    const t0 = Date.now();
    expect(() => withRegistryLock(registry, () => "ran")).toThrow(/registry is busy: .* has not been released for 2 s/);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(LOCK_STUCK_MS - 50);
    expect(took).toBeLessThan(LOCK_STUCK_MS + 3_000);
    rmSync(`${registry}.lock`);
  });
});
