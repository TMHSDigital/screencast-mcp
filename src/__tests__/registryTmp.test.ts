/** A failed registry write leaves no temp file behind (#601). */
import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fail = vi.hoisted(() => ({ on: false }));
vi.mock("../utils/fileLock.js", async (orig) => {
  const real = await orig<typeof import("../utils/fileLock.js")>();
  return {
    ...real,
    renameWithRetry: (from: string, to: string, ms?: number) => {
      if (fail.on) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      real.renameWithRetry(from, to, ms);
    },
  };
});

const { SessionStore } = await import("../utils/sessions.js");

describe("registry persist", () => {
  it("removes its temp file when the rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-regtmp-"));
    try {
      const path = join(dir, "sessions.json");
      const store = new SessionStore(path);
      store.load();
      store.create({ id: "a", target: "full", outputPath: join(dir, "a.mp4"), fps: 30, quality: "standard", pid: 1, status: "stopped", startedAt: new Date().toISOString() });
      fail.on = true;
      expect(() => store.update("a", { durationSec: 3 })).toThrow(/EPERM/);
      expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
      expect(existsSync(path)).toBe(true);
    } finally {
      fail.on = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
