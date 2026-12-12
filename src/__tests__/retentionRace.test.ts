/** Edits retention deletes only the file its age check judged (#630). */
import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = { onStat: null as null | ((p: string) => void) };
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    stat: async (p: import("node:fs").PathLike, ...rest: unknown[]) => {
      hook.onStat?.(String(p));
      return (real.stat as (...a: unknown[]) => unknown)(p, ...rest);
    },
  };
});

describe("pruneEdits while an edit lands", () => {
  it("keeps an output rewritten after its age was checked", async () => {
    const { pruneEdits } = await import("../utils/retention.js");
    const root = mkdtempSync(join(tmpdir(), "sc-ret-race-"));
    try {
      const edits = join(root, "edits");
      mkdirSync(edits, { recursive: true });
      const out = join(edits, "demo.mp4");
      writeFileSync(out, "old edit");
      const old = Date.now() / 1000 - 10 * 86_400;
      utimesSync(out, old, old);
      let fired = false;
      hook.onStat = (p) => {
        // The sidecar checks run after the age check: a finished edit with
        // overwrite: true replaces the file in that gap.
        if (!fired && p.startsWith(out) && p !== out) {
          fired = true;
          writeFileSync(out, "new edit");
        }
      };
      const res = await pruneEdits(7, Date.now(), root);
      expect(fired).toBe(true);
      expect(res.removed).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("new edit");
    } finally {
      hook.onStat = null;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still removes an old output nobody touched", async () => {
    const { pruneEdits } = await import("../utils/retention.js");
    const root = mkdtempSync(join(tmpdir(), "sc-ret-old-"));
    try {
      mkdirSync(join(root, "edits"), { recursive: true });
      const out = join(root, "edits", "old.mp4");
      writeFileSync(out, "x");
      const old = Date.now() / 1000 - 10 * 86_400;
      utimesSync(out, old, old);
      expect((await pruneEdits(7, Date.now(), root)).removed).toBe(1);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
