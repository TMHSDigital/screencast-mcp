/** #634: a "now" marker added while a stop or pause is finishing lands where
 * the capture was told to stop, not past the end of the video. */
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, type SessionRecord } from "../utils/sessions.js";
import { addSessionMarker } from "../utils/sessionMarker.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("add_marker during a stop's or pause's finish (#634)", () => {
  for (const why of ["stop", "pause"] as const) {
    it(`clamps "now" to the ${why} request`, () => {
      const dir = mkdtempSync(join(tmpdir(), "sc-mark-quit-"));
      dirs.push(dir);
      vi.useFakeTimers({ now: 10_000, toFake: ["Date"] });
      const store = new SessionStore(join(dir, "sessions.json"));
      store.load();
      const rec: SessionRecord = {
        id: "s1", target: "full", outputPath: join(dir, "rec.mp4"), fps: 30, quality: "standard",
        pid: 1, status: "recording", startedAt: new Date(10_000).toISOString(), videoStartMs: 10_000,
      };
      store.create(rec);
      vi.setSystemTime(11_000); // 1 s of video, then the quit
      store.beginQuit("s1", why);
      vi.setSystemTime(14_000); // the finish takes 3 s more
      expect(addSessionMarker(store, "s1", "late").t).toBe(1);
      store.endQuit("s1");
    });
  }
});
