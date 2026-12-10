/**
 * Recording index and search (#245): keyframe planning, segment merging,
 * attaching events/markers/cues, the sidecar location, and search scoring
 * with secret masking. #255: cache reuse, per-file sidecars, punctuation
 * queries. #266: masked screen text. Pure, no ffmpeg.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INDEX_VERSION,
  MAX_MATCHES_PER_HIT,
  attach,
  canReuseIndex,
  cueTexts,
  defaultTranscriptPath,
  eventTexts,
  fallbackIndexPath,
  findIndex,
  fingerprintFile,
  indexMatchesVideo,
  indexSidecarPath,
  indexWritePath,
  legacyIndexSidecarPath,
  libraryIndexDirs,
  listLibraryIndexes,
  maskSegmentText,
  writeIndex,
  keyframeTime,
  markerTexts,
  mergeSegments,
  parseIndex,
  planKeyframes,
  sameFingerprint,
  searchIndex,
  searchLibrary,
  segmentsFrom,
  type IndexSegment,
  type RecordingIndex,
} from "../utils/recordingIndex.js";
import type { InputEvent } from "../utils/events.js";

function makeIndex(segments: IndexSegment[]): RecordingIndex {
  return {
    version: INDEX_VERSION,
    video: "rec.mp4",
    fingerprint: { size: 1, mtimeMs: 1, sample: "x" },
    durationSec: segments.at(-1)?.end ?? 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    sceneThreshold: 0.03,
    maxFrames: 120,
    framesRead: segments.length,
    ocr: true,
    segments,
  };
}

describe("planKeyframes", () => {
  it("keeps 0 and the strongest scene changes, in time order", () => {
    const changes = [
      { timeSec: 4, score: 0.5 },
      { timeSec: 2, score: 0.9 },
      { timeSec: 6, score: 0.1 },
    ];
    expect(planKeyframes(changes, 8, 3, 100)).toEqual([0, 2, 4]);
  });

  it("halves the longest gaps until none exceeds maxGap, within the cap", () => {
    expect(planKeyframes([], 40, 10, 10)).toEqual([0, 10, 20, 30]);
    // The cap wins over the gap rule.
    expect(planKeyframes([], 40, 2, 10)).toEqual([0, 20]);
  });

  it("ignores changes at or past the end", () => {
    expect(planKeyframes([{ timeSec: 9, score: 1 }], 5, 5, 100)).toEqual([0]);
  });
});

describe("segments", () => {
  it("run from each keyframe to the next, the last to the end", () => {
    expect(segmentsFrom([0, 2.5, 7], 10)).toEqual([
      { start: 0, end: 2.5 },
      { start: 2.5, end: 7 },
      { start: 7, end: 10 },
    ]);
  });

  it("grab their keyframe just inside, never past the end", () => {
    expect(keyframeTime({ start: 3, end: 10 })).toBe(3.25);
    expect(keyframeTime({ start: 3, end: 3.2 })).toBe(3.1);
  });

  it("merge neighbours that read the same text", () => {
    const merged = mergeSegments([
      { start: 0, end: 2, ocr: ["A"] },
      { start: 2, end: 4, ocr: ["A"] },
      { start: 4, end: 6, ocr: ["B"] },
      { start: 6, end: 8, ocr: ["A"] },
    ]);
    expect(merged.map((s) => [s.start, s.end, s.ocr.join()])).toEqual([
      [0, 4, "A"],
      [4, 6, "B"],
      [6, 8, "A"],
    ]);
  });
});

describe("event, marker, and cue text", () => {
  it("keeps clicks, shortcuts, typing, scrolls, and gaps, never moves or ups", () => {
    const events: InputEvent[] = [
      { t: 0.5, type: "move", x: 1, y: 1, inFrame: true },
      { t: 1, type: "down", x: 10.4, y: 20, inFrame: true, button: "left" },
      { t: 1.1, type: "up", x: 10, y: 20, inFrame: true, button: "left" },
      { t: 2, type: "key", x: 0, y: 0, inFrame: true, keys: "Ctrl+S" },
      { t: 3, type: "typing", x: 0, y: 0, inFrame: true, durationSec: 1.5 },
      { t: 4, type: "wheel", x: 5, y: 5, inFrame: true, delta: -2, axis: "vertical" },
      { t: 5, type: "gap", x: 0, y: 0, inFrame: true, durationSec: 3, reason: "input_not_seen" },
    ];
    expect(eventTexts(events)).toEqual([
      { t: 1, text: "click left at 10,20" },
      { t: 2, text: "shortcut Ctrl+S" },
      { t: 3, text: "typing 1.5 s" },
      { t: 4, text: "scroll down at 5,5" },
      { t: 5, text: "event gap (input_not_seen)" },
    ]);
  });

  it("flattens cue text and drops empty cues", () => {
    expect(cueTexts([{ start: 1, end: 2, text: "Hello\nworld" }, { start: 3, end: 4, text: "  " }])).toEqual([
      { t: 1, text: "Hello world" },
    ]);
    expect(markerTexts([{ t: 2, label: "Bug" }])).toEqual([{ t: 2, text: "Bug" }]);
  });

  it("attach each item to the segment holding its time", () => {
    const segs: IndexSegment[] = [
      { start: 0, end: 5, ocr: [] },
      { start: 5, end: 10, ocr: [], markers: [{ t: 1, text: "stale" }] },
    ];
    const out = attach(segs, [{ t: 7, text: "m2" }, { t: 4.9, text: "m1" }, { t: 10, text: "end" }], "markers");
    expect(out[0]!.markers).toEqual([{ t: 4.9, text: "m1" }]);
    expect(out[1]!.markers).toEqual([{ t: 7, text: "m2" }, { t: 10, text: "end" }]);
    // The input is untouched.
    expect(segs[1]!.markers).toEqual([{ t: 1, text: "stale" }]);
  });

  it("places items like a linear scan would, across many segments (#358)", () => {
    const segs: IndexSegment[] = Array.from({ length: 600 }, (_, i) => ({ start: 2 + i * 5, end: 2 + (i + 1) * 5, ocr: [] }));
    const items = [-1, 0, 2, 4.99, 7, 1500, 3001.9, 3002, 9999].map((t) => ({ t, text: String(t) }));
    const out = attach(segs, items, "events");
    const where = (t: number) => out.findIndex((s) => s.events?.some((e) => e.t === t));
    expect([-1, 0, 2, 4.99, 7, 1500, 3001.9, 3002, 9999].map(where)).toEqual([0, 0, 0, 0, 1, 299, 599, 599, 599]);
  });
});

describe("searchIndex", () => {
  const index = makeIndex([
    { start: 0, end: 4, ocr: ["File Edit View", "Untitled"] },
    { start: 4, end: 9, ocr: ["Save failed: disk full", "OK"], events: [{ t: 4.5, text: "shortcut Ctrl+S" }] },
    { start: 9, end: 12, ocr: ["export TOKEN=ghp_Abc123Def456Ghi789Jkl"], transcript: [{ t: 10.2, text: "now the save works" }] },
    { start: 12, end: 15, ocr: ["Saved", "disk check failed"], markers: [{ t: 13, text: "retry" }] },
  ]);

  it("finds a phrase with its segment times, best first", () => {
    const { hits, total } = searchIndex(index, "Save failed");
    expect(total).toBe(2);
    expect(hits[0]).toMatchObject({ start: 4, end: 9, t: 4, score: 2 });
    expect(hits[0]!.matches[0]).toEqual({ source: "screen", t: 4, text: "Save failed: disk full" });
    // Every word, spread over lines, scores lower.
    expect(hits[1]).toMatchObject({ start: 12, score: 1 });
  });

  it("tolerates OCR misreads", () => {
    expect(searchIndex(index, "SAVE FAI1ED").hits[0]?.start).toBe(4);
  });

  it("uses a cue, marker, or event time when that is what matched", () => {
    expect(searchIndex(index, "save works").hits[0]).toMatchObject({ t: 10.2, start: 9 });
    expect(searchIndex(index, "retry").hits[0]).toMatchObject({ t: 13, matches: [{ source: "marker" }] });
    expect(searchIndex(index, "ctrl+s").hits[0]).toMatchObject({ t: 4.5, matches: [{ source: "event" }] });
  });

  it("matches masked text, so neither snippets nor hit counts reveal a secret (#266)", () => {
    expect(searchIndex(index, "ghp_", { regex: true }).total).toBe(0);
    expect(searchIndex(index, "Abc123").total).toBe(0);
    const { hits } = searchIndex(index, "export");
    expect(hits[0]!.matches[0]!.text).toBe("export [REDACTED]");
  });

  it("can skip masking when asked", () => {
    expect(searchIndex(index, "TOKEN", { secretPattern: null }).hits[0]!.matches[0]!.text).toContain("ghp_Abc123");
    expect(searchIndex(index, "ghp_", { regex: true, secretPattern: null }).total).toBe(1);
  });

  it("rejects a query with no letters or digits, unless it is a regex (#255)", () => {
    for (const q of ["-", "_", "--", " - ", "...", ":"]) expect(() => searchIndex(index, q)).toThrow(/letter or digit/);
    expect(searchIndex(index, "ctrl+s").total).toBe(1);
    expect(searchIndex(index, ":", { regex: true }).total).toBe(1);
  });

  it("refuses another recording's index (#255)", () => {
    expect(() => searchIndex(index, "Saved", { video: "rec.mkv" })).toThrow(/is for rec\.mp4, not rec\.mkv/);
    expect(searchIndex(index, "Saved", { video: "rec.mp4" }).total).toBe(1);
    // A recording moved along with its sidecar still matches by content.
    expect(searchIndex(index, "Saved", { video: join("moved", "x.mp4"), fingerprint: index.fingerprint }).total).toBe(1);
  });

  it("limits hits and matches per hit", () => {
    const many = makeIndex([{ start: 0, end: 1, ocr: Array.from({ length: 9 }, (_, i) => `row ${i}`) }]);
    const { hits } = searchIndex(many, "row");
    expect(hits[0]!.matches).toHaveLength(MAX_MATCHES_PER_HIT);
    expect(searchIndex(index, "s", { limit: 1 }).hits).toHaveLength(1);
  });

  it("rejects an empty query and a bad regex", () => {
    expect(() => searchIndex(index, "  ")).toThrow(/empty/);
    expect(() => searchIndex(index, "(", { regex: true })).toThrow(/Invalid regex/);
  });
});

describe("index files", () => {
  const dirs: string[] = [];
  afterEach(() => {
    delete process.env.SCREENCAST_ALLOWED_DIRS;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("sit next to the video, or under edits/indexes when that folder is not allowed", () => {
    expect(indexSidecarPath(join("a", "rec.final.mp4"))).toBe(join("a", "rec.final.mp4.index.json"));
    expect(indexSidecarPath("demo.mp4")).not.toBe(indexSidecarPath("demo.mkv"));
    expect(legacyIndexSidecarPath(join("a", "rec.final.mp4"))).toBe(join("a", "rec.final.index.json"));
    const allowed = mkdtempSync(join(tmpdir(), "sc-idx-ok-"));
    const outside = mkdtempSync(join(tmpdir(), "sc-idx-out-"));
    dirs.push(allowed, outside);
    process.env.SCREENCAST_ALLOWED_DIRS = allowed;
    const edits = join(allowed, "edits");
    expect(indexWritePath(join(allowed, "rec.mp4"), edits)).toBe(join(allowed, "rec.mp4.index.json"));
    const fallback = indexWritePath(join(outside, "rec.mp4"), edits);
    expect(fallback).toBe(fallbackIndexPath(join(outside, "rec.mp4"), edits));
    expect(fallback.startsWith(join(edits, "indexes"))).toBe(true);
    expect(fallbackIndexPath(join(allowed, "rec.mp4"), edits)).not.toBe(fallback);
  });

  it("read a legacy demo.index.json only for the recording it was built from (#255)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-idx-legacy-"));
    dirs.push(dir);
    const edits = join(dir, "edits");
    const mp4 = join(dir, "demo.mp4");
    const mkv = join(dir, "demo.mkv");
    writeIndex(legacyIndexSidecarPath(mp4), { ...makeIndex([]), video: mp4 });
    expect(findIndex(mp4, edits)).toBe(legacyIndexSidecarPath(mp4));
    expect(findIndex(mkv, edits)).toBeNull();
    // The full-name sidecar wins once it exists.
    writeIndex(indexSidecarPath(mkv), { ...makeIndex([]), video: mkv });
    expect(findIndex(mkv, edits)).toBe(indexSidecarPath(mkv));
    expect(indexMatchesVideo({ video: mp4.toUpperCase(), fingerprint: makeIndex([]).fingerprint }, mp4)).toBe(process.platform === "win32");
  });

  it("parse only a current index", () => {
    expect(parseIndex(JSON.stringify(makeIndex([])))).not.toBeNull();
    expect(parseIndex(JSON.stringify({ ...makeIndex([]), version: 0 }))).toBeNull();
    expect(parseIndex("not json")).toBeNull();
  });

  it("fingerprint a file by size, mtime, and its ends", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-idx-fp-"));
    dirs.push(dir);
    const file = join(dir, "v.bin");
    writeFileSync(file, Buffer.alloc(200_000, 1));
    const a = fingerprintFile(file);
    expect(sameFingerprint(a, fingerprintFile(file))).toBe(true);
    const buf = Buffer.alloc(200_000, 1);
    buf[199_999] = 2;
    writeFileSync(file, buf);
    utimesSync(file, new Date(a.mtimeMs), new Date(a.mtimeMs));
    expect(sameFingerprint(a, fingerprintFile(file))).toBe(false);
  });
});

describe("canReuseIndex (#255)", () => {
  const prior = makeIndex([{ start: 0, end: 1, ocr: [] }]);
  const want = { fingerprint: prior.fingerprint, sceneThreshold: 0.03, maxFrames: 120, ocrAvailable: true };

  it("reuses a matching index", () => {
    expect(canReuseIndex(prior, want)).toBe(true);
    expect(canReuseIndex(null, want)).toBe(false);
  });

  it("rebuilds when the file or the settings changed", () => {
    expect(canReuseIndex(prior, { ...want, fingerprint: { ...want.fingerprint, size: 2 } })).toBe(false);
    expect(canReuseIndex(prior, { ...want, sceneThreshold: 0.1 })).toBe(false);
    expect(canReuseIndex(prior, { ...want, maxFrames: 60 })).toBe(false);
  });

  it("rebuilds an index made without OCR once OCR works", () => {
    const noOcr = { ...prior, ocr: false, framesRead: 0 };
    expect(canReuseIndex(noOcr, want)).toBe(false);
    expect(canReuseIndex(noOcr, { ...want, ocrAvailable: false })).toBe(true);
  });

  it("rebuilds when the OCR language changed (#379)", () => {
    expect(canReuseIndex(prior, { ...want, ocrLanguage: "de-DE" })).toBe(false);
    const german = { ...prior, ocrLanguage: "de-DE" };
    expect(canReuseIndex(german, { ...want, ocrLanguage: "de-DE" })).toBe(true);
    expect(canReuseIndex(german, want)).toBe(false);
    // An index without OCR has no language to mismatch.
    expect(canReuseIndex({ ...prior, ocr: false, framesRead: 0 }, { ...want, ocrAvailable: false, ocrLanguage: "ja" })).toBe(true);
  });
});

describe("masked screen text (#266)", () => {
  const segments: IndexSegment[] = [
    { start: 0, end: 2, ocr: ["OPENAI_API_KEY=sk-proj-abcdefghijklmnop", "Settings"], transcript: [{ t: 1, text: "hi" }] },
    { start: 2, end: 4, ocr: ["password: hunter2", "ghp-Abc123Def456Ghi789"] },
    { start: 4, end: 5, ocr: [] },
  ];

  it("leaves no secret-pattern match in the sidecar", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-idx-mask-"));
    try {
      const path = join(dir, "rec.mp4.index.json");
      writeIndex(path, makeIndex(maskSegmentText(segments)));
      const text = readFileSync(path, "utf8");
      for (const secret of ["sk-proj-abcdef", "hunter2", "Abc123Def456"]) expect(text).not.toContain(secret);
      expect(text).toContain("Settings");
      expect(text).toContain("[REDACTED]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps everything else, and masking twice changes nothing", () => {
    const once = maskSegmentText(segments);
    expect(once[0]!.transcript).toEqual(segments[0]!.transcript);
    expect(once[2]).toEqual(segments[2]);
    expect(maskSegmentText(once)).toEqual(once);
  });
});

describe("defaultTranscriptPath (#255)", () => {
  const video = join("rec", "demo.mp4");

  it("prefers <file name>.srt, then <base name>.srt", () => {
    expect(defaultTranscriptPath(video, ["demo.mp4", "demo.mp4.srt", "demo.srt"])).toEqual({ path: `${video}.srt`, ambiguous: false });
    expect(defaultTranscriptPath(video, ["demo.mp4", "demo.srt"])).toEqual({ path: join("rec", "demo.srt"), ambiguous: false });
    expect(defaultTranscriptPath(video, ["demo.mp4"])).toEqual({ path: null, ambiguous: false });
  });

  it("skips <base name>.srt when another video shares the base name", () => {
    expect(defaultTranscriptPath(video, ["demo.mp4", "demo.mkv", "demo.srt"])).toEqual({ path: null, ambiguous: true });
    expect(defaultTranscriptPath(video, ["demo.mp4", "demo.mkv", "demo.mp4.srt"]).path).toBe(`${video}.srt`);
    // Other files with the base name are fine.
    expect(defaultTranscriptPath(video, ["demo.mp4", "demo.mp4.index.json", "demo.srt"]).path).toBe(join("rec", "demo.srt"));
  });
});

describe("library search (#325)", () => {
  const at = (video: string, createdAt: string, ocr: string[]) => ({ ...makeIndex([{ start: 0, end: 5, ocr }]), video, createdAt });

  it("groups hits by recording, best first, and names each hit's video", () => {
    const res = searchLibrary(
      [
        { indexPath: "a.index.json", index: at("a.mp4", "2026-01-01", ["Build failed"]) },
        { indexPath: "b.index.json", index: at("b.mp4", "2026-01-01", ["nothing here"]) },
        { indexPath: "c.index.json", index: at("c.mp4", "2026-01-01", ["build", "failed later"]) },
      ],
      "build failed",
    );
    expect(res.searched).toBe(3);
    expect(res.recordings.map((r) => r.video)).toEqual(["a.mp4", "c.mp4"]);
    expect(res.hits[0]).toMatchObject({ video: "a.mp4", score: 2 });
    expect(res.total).toBe(2);
  });

  it("uses only the newest index of a video that has several", () => {
    const res = searchLibrary(
      [
        { indexPath: "old.index.json", index: at("v.mp4", "2026-01-01", ["Saved"]) },
        { indexPath: "new.index.json", index: at("v.mp4", "2026-02-01", ["Opened"]) },
      ],
      "saved",
    );
    expect(res.searched).toBe(1);
    expect(res.total).toBe(0);
  });

  it("rejects a bad query even with no indexes", () => {
    expect(() => searchLibrary([], "---")).toThrow(/letter or digit/);
    expect(() => searchLibrary([], "(", { regex: true })).toThrow(/Invalid regex/);
  });

  it("lists index files from recordings/, edits/ and edits/indexes/", () => {
    const root = mkdtempSync(join(tmpdir(), "screencast-lib-"));
    try {
      for (const d of libraryIndexDirs(root)) mkdirSync(d, { recursive: true });
      writeFileSync(join(root, "recordings", "r.mp4.index.json"), "{}");
      writeFileSync(join(root, "edits", "indexes", "x-1.index.json"), "{}");
      writeFileSync(join(root, "recordings", "r.mp4"), "");
      expect(listLibraryIndexes(root).map((p) => p.slice(root.length + 1)).sort()).toEqual(
        [join("edits", "indexes", "x-1.index.json"), join("recordings", "r.mp4.index.json")].sort(),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("search cost (#346)", () => {
  it("a multi-word query over one crowded segment is fast and stable across calls", () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `log line ${i} connection ${i % 7 === 0 ? "refused" : "ok"}`);
    const index = makeIndex([{ start: 0, end: 30, ocr: [], logs: lines.map((text, i) => ({ t: i / 1000, text })) }]);
    const started = Date.now();
    const first = searchIndex(index, "line refused");
    const second = searchIndex(index, "line refused");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(first.total).toBe(1);
    expect(second).toEqual(first);
  });

  it("readIndexCached re-parses an index file only when it changes", async () => {
    const { readIndexCached } = await import("../utils/recordingIndex.js");
    const dir = mkdtempSync(join(tmpdir(), "sc-idxcache-"));
    try {
      const p = join(dir, "a.mp4.index.json");
      writeIndex(p, makeIndex([{ start: 0, end: 1, ocr: ["one"] }]));
      const a = readIndexCached(p);
      expect(readIndexCached(p)).toBe(a);
      writeIndex(p, makeIndex([{ start: 0, end: 1, ocr: ["two", "more text"] }]));
      utimesSync(p, new Date(), new Date(Date.now() + 5000));
      const b = readIndexCached(p);
      expect(b).not.toBe(a);
      expect(b?.segments[0]?.ocr).toEqual(["two", "more text"]);
      rmSync(p);
      expect(readIndexCached(p)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a scan larger than the cache keeps what it cached instead of cycling it (#497)", async () => {
    const { readIndexCached, setIndexCacheBudgetForTests } = await import("../utils/recordingIndex.js");
    const dir = mkdtempSync(join(tmpdir(), "sc-idxscan-"));
    const paths = Array.from({ length: 6 }, (_, i) => join(dir, `s${i}.mp4.index.json`));
    paths.forEach((p, i) => writeIndex(p, makeIndex([{ start: 0, end: 1, ocr: [`scan ${i}`] }])));
    const size = statSync(paths[0]!).size;
    // Room for three of the six (the sizes differ by a byte at most).
    const prev = setIndexCacheBudgetForTests(size * 3 + 2);
    try {
      const scan = () => paths.map((p) => readIndexCached(p, { evict: false }));
      const first = scan();
      const second = scan();
      // The first three stay cached and are hits on every scan.
      for (let i = 0; i < 3; i++) expect(second[i]).toBe(first[i]);
      // The rest are read again, without pushing the first three out.
      for (let i = 3; i < 6; i++) expect(second[i]).not.toBe(first[i]);
      expect(scan()[0]).toBe(first[0]);
      // An ordinary read still evicts, least recently used first.
      const lru = paths.map((p) => readIndexCached(p));
      expect(readIndexCached(paths[5]!)).toBe(lru[5]);
    } finally {
      setIndexCacheBudgetForTests(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a repeated scan of more than 64 indexes is served from the cache (#392)", async () => {
    const { readIndexCached } = await import("../utils/recordingIndex.js");
    const dir = mkdtempSync(join(tmpdir(), "sc-idxlru-"));
    try {
      const paths = Array.from({ length: 80 }, (_, i) => join(dir, `r${i}.mp4.index.json`));
      paths.forEach((p, i) => writeIndex(p, makeIndex([{ start: 0, end: 1, ocr: [`clip ${i}`] }])));
      const first = paths.map((p) => readIndexCached(p));
      const second = paths.map((p) => readIndexCached(p));
      second.forEach((idx, i) => expect(idx).toBe(first[i]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // 160 small file writes and reads: about 0.4 s on a Windows runner, but
    // one run stalled past the 5 s default. It checks cache identity, not time.
  }, 20_000);
});
