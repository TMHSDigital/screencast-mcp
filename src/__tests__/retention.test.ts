/** #209, #413: SCREENCAST_RETENTION_DAYS prunes old captures and SCREENCAST_EDITS_RETENTION_DAYS old edits, never recordings. */
import { describe, it, expect, afterAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EDITS_RETENTION_ENV,
  editsRetentionDays,
  cleanOutputFolder,
  pruneCaptures,
  pruneEdits,
  retentionDays,
  RETENTION_ENV,
  startRetention,
} from "../utils/retention.js";

const root = mkdtempSync(join(tmpdir(), "sc-retention-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const DAY = 86_400_000;
function file(rel: string, ageDays: number): string {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, "x");
  const t = (Date.now() - ageDays * DAY) / 1000;
  utimesSync(p, t, t);
  return p;
}

describe("capture retention (#209)", () => {
  it("is off unless set to a positive number of days", () => {
    expect(retentionDays({})).toBeNull();
    expect(retentionDays({ [RETENTION_ENV]: "0" })).toBeNull();
    expect(retentionDays({ [RETENTION_ENV]: "soon" })).toBeNull();
    expect(retentionDays({ [RETENTION_ENV]: "7" })).toBe(7);
  });

  it("deletes old screenshots, frames, and raw event logs, and keeps the rest", async () => {
    const oldShot = file("screenshots/ocr-old.png", 10);
    const newShot = file("screenshots/shot-new.png", 1);
    const oldFrame = file("frames/sample-1/frame_00001.png", 10);
    const oldRaw = file("recordings/rec-1.events.raw", 10);
    const oldRec = file("recordings/rec-1.mp4", 10);
    const oldEvents = file("recordings/rec-1.events.jsonl", 10);
    const oldEdit = file("edits/clip.mp4", 10);

    const r = await pruneCaptures(7, Date.now(), root);
    expect(r.removed).toBe(3);
    for (const gone of [oldShot, oldFrame, oldRaw]) expect(existsSync(gone)).toBe(false);
    for (const kept of [newShot, oldRec, oldEvents, oldEdit]) expect(existsSync(kept)).toBe(true);
  });

  it("does not follow a junction out of SCREENCAST_HOME", async () => {
    const outside = mkdtempSync(join(tmpdir(), "sc-retention-outside-"));
    try {
      const theirs = join(outside, "old.txt");
      writeFileSync(theirs, "x");
      const t = (Date.now() - 10 * DAY) / 1000;
      utimesSync(theirs, t, t);
      mkdirSync(join(root, "frames"), { recursive: true });
      symlinkSync(outside, join(root, "frames", "linked"), "junction");
      await pruneCaptures(7, Date.now(), root);
      expect(existsSync(theirs)).toBe(true);
      expect(existsSync(join(root, "frames", "linked"))).toBe(true);
    } finally {
      rmSync(join(root, "frames", "linked"), { force: true, recursive: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("deletes old index_recording sidecars under SCREENCAST_HOME, never the recordings (#266)", async () => {
    const oldIdx = file("recordings/rec-2.mp4.index.json", 10);
    const oldTmp = file("recordings/rec-2.mp4.index.json.123.tmp", 10);
    const oldEditIdx = file("edits/clip.mp4.index.json", 10);
    const oldFallback = file("edits/indexes/rec-abcdef123456.index.json", 10);
    const newIdx = file("recordings/rec-3.mp4.index.json", 1);
    const rec = file("recordings/rec-2.mp4", 10);
    const edit = file("edits/clip.mp4", 10);
    const nested = file("edits/project/old.index.json", 10);

    const r = await pruneCaptures(7, Date.now(), root);
    expect(r.removed).toBe(4);
    for (const gone of [oldIdx, oldTmp, oldEditIdx, oldFallback]) expect(existsSync(gone)).toBe(false);
    for (const kept of [newIdx, rec, edit, nested]) expect(existsSync(kept)).toBe(true);
  });
});

describe("edits retention (#413)", () => {
  it("is its own opt-in setting", () => {
    expect(editsRetentionDays({})).toBeNull();
    expect(editsRetentionDays({ [RETENTION_ENV]: "7" })).toBeNull();
    expect(editsRetentionDays({ [EDITS_RETENTION_ENV]: "0" })).toBeNull();
    expect(editsRetentionDays({ [EDITS_RETENTION_ENV]: "30" })).toBe(30);
  });

  it("deletes old edits, keeps ones whose spec or markers were touched since, and never recordings", async () => {
    const base = mkdtempSync(join(root, "edits-"));
    const at = (rel: string, age: number) => {
      const p = join(base, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "x");
      const t = (Date.now() - age * DAY) / 1000;
      utimesSync(p, t, t);
      return p;
    };
    const oldEdit = at("edits/old-clip.mp4", 40);
    const oldSpec = at("edits/old-clip.mp4.edit.json", 40);
    const newEdit = at("edits/new-clip.mp4", 2);
    const reworked = at("edits/reworked.mp4", 40);
    const reworkedSpec = at("edits/reworked.mp4.edit.json", 1);
    const marked = at("edits/marked.mp4", 40);
    const markedMarkers = at("edits/marked.markers.json", 1);
    const oldReport = at("edits/bug-report-1/report.md", 40);
    const aged = (Date.now() - 40 * DAY) / 1000;
    utimesSync(join(base, "edits/bug-report-1"), aged, aged);
    const indexFallback = at("edits/indexes/rec-abc.index.json", 40);
    const rec = at("recordings/rec-1.mp4", 40);

    const r = await pruneEdits(30, Date.now(), base);
    expect(r.removed).toBe(3);
    for (const gone of [oldEdit, oldSpec, oldReport]) expect(existsSync(gone)).toBe(false);
    expect(existsSync(join(base, "edits/bug-report-1"))).toBe(false);
    for (const kept of [newEdit, reworked, reworkedSpec, marked, markedMarkers, indexFallback, rec]) expect(existsSync(kept)).toBe(true);
  });

  it("keeps a worked-on edit's old spec and sidecars along with it (#579)", async () => {
    const base = mkdtempSync(join(root, "edits-group-"));
    const at = (rel: string, age: number) => {
      const p = join(base, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "x");
      const t = (Date.now() - age * DAY) / 1000;
      utimesSync(p, t, t);
      return p;
    };
    // Markers touched yesterday keep the edit, and with it its older files.
    const clip = at("edits/clip.mp4", 40);
    const spec = at("edits/clip.mp4.edit.json", 40);
    const events = at("edits/clip.mp4.events.jsonl", 40);
    const srt = at("edits/clip.srt", 40);
    at("edits/clip.mp4.markers.json", 1);
    // A new edit keeps its old event log too; an abandoned one goes whole.
    at("edits/fresh.mp4", 1);
    const freshLog = at("edits/fresh.mp4.logs.jsonl", 40);
    const gone = [at("edits/old.mp4", 40), at("edits/old.mp4.edit.json", 40), at("edits/old.mp4.events.jsonl", 40), at("edits/old.srt", 40)];

    await pruneEdits(30, Date.now(), base);
    for (const kept of [clip, spec, events, srt, freshLog]) expect(existsSync(kept), kept).toBe(true);
    for (const g of gone) expect(existsSync(g), g).toBe(false);
  });

  it("schedules nothing when both settings are off, and prunes again on its timer", async () => {
    const base = mkdtempSync(join(root, "sched-"));
    const lines: string[] = [];
    // Each finished prune resolves the next waiter: the test waits on the
    // prunes themselves, not on wall time, so a loaded machine cannot fail it (#515).
    const waiters: Array<() => void> = [];
    const pruned = () => new Promise<void>((r) => waiters.push(r));
    const opts = { root: () => base, log: (l: string) => void lines.push(l), intervalMs: 1_000, afterRun: () => waiters.shift()?.() };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      expect(vi.getTimerCount()).toBe(0);
      startRetention({ ...opts, env: {} })();
      expect(vi.getTimerCount()).toBe(0);
      const first = pruned();
      const stop = startRetention({ ...opts, env: { [EDITS_RETENTION_ENV]: "30" } });
      expect(vi.getTimerCount()).toBe(1);
      await first; // the first prune, of nothing
      expect(lines).toEqual([]);
      // A file that ages past the cutoff while the server runs goes on the next tick.
      const p = join(base, "edits", "later.mp4");
      mkdirSync(join(base, "edits"), { recursive: true });
      writeFileSync(p, "x");
      const t = (Date.now() - 40 * DAY) / 1000;
      utimesSync(p, t, t);
      const second = pruned();
      vi.advanceTimersByTime(1_000);
      await second;
      expect(existsSync(p)).toBe(false);
      expect(lines.join("\n")).toMatch(/Deleted 1 edit file\(s\) older than 30 day\(s\) \(SCREENCAST_EDITS_RETENTION_DAYS\)/);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a tick while a prune is still running instead of overlapping it (#515)", async () => {
    const base = mkdtempSync(join(root, "overlap-"));
    let runs = 0;
    const waiters: Array<() => void> = [];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const done = new Promise<void>((r) => waiters.push(r));
      const stop = startRetention({ root: () => base, log: () => {}, intervalMs: 1_000, env: { [EDITS_RETENTION_ENV]: "30" }, afterRun: () => { runs++; waiters.shift()?.(); } });
      // Three ticks before the first prune has had a chance to finish.
      vi.advanceTimersByTime(3_000);
      await done;
      expect(runs).toBe(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("prune failures are reported (#593)", () => {
  it("names a folder that could not be read instead of skipping it silently", async () => {
    const home = mkdtempSync(join(tmpdir(), "sc-prune-fail-"));
    try {
      // A file where the folder should be: readdir fails with ENOTDIR.
      writeFileSync(join(home, "screenshots"), "x");
      const r = await cleanOutputFolder("screenshots", 0, { dryRun: true, root: home });
      expect(r.failed).toEqual([`${join(home, "screenshots")}: ENOTDIR`]);
      // A folder that does not exist yet is not a failure.
      expect((await cleanOutputFolder("frames", 0, { dryRun: true, root: home })).failed).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

