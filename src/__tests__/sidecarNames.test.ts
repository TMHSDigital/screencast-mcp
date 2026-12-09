/**
 * Sidecar names (#394): one helper builds every name; events, markers, perf
 * and logs carry the recording's full file name, so same-stem files have
 * their own, and the stem-keyed names from before are still read. A delete
 * leaves the stem-keyed sidecars another same-stem file may own.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { markersPath, readMarkers, writeMarkers } from "../utils/chapters.js";
import { eventPaths } from "../utils/events.js";
import { logsPath } from "../utils/logTail.js";
import { perfPath } from "../utils/perf.js";
import { indexSidecarPath, legacyIndexSidecarPath } from "../utils/recordingIndex.js";
import { recordingSidecars } from "../utils/recordingFiles.js";
import { existingSidecarPath, legacySidecarPath, sharesSidecars, sidecarPath } from "../utils/sidecars.js";
import { writeRetimedSidecars } from "../utils/sidecarRetime.js";

const dir = mkdtempSync(join(tmpdir(), "sc-sidecar-names-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fresh folder, so one test's files are not another's legacy sidecars. */
const folder = (name: string) => mkdtempSync(join(dir, `${name}-`));

describe("sidecar names (#394)", () => {
  const v = join("C:", "r", "demo.v2.mp4");
  const at = (name: string) => join("C:", "r", name);

  it("key events, markers, logs and perf on the full file name", () => {
    expect(eventPaths(v)).toEqual({ raw: at("demo.v2.mp4.events.raw"), jsonl: at("demo.v2.mp4.events.jsonl") });
    expect(markersPath(v)).toBe(at("demo.v2.mp4.markers.json"));
    expect(logsPath(v)).toBe(at("demo.v2.mp4.logs.jsonl"));
    expect(perfPath(v)).toBe(at("demo.v2.mp4.perf.jsonl"));
    expect(indexSidecarPath(v)).toBe(at("demo.v2.mp4.index.json"));
    for (const kind of ["events.jsonl", "events.raw", "markers.json", "logs.jsonl", "perf.jsonl"] as const) {
      expect(sidecarPath(v, kind)).toBe(at(`demo.v2.mp4.${kind}`));
    }
  });

  it("keep the transcript, the timeline spec and the old index on the base name", () => {
    expect(sidecarPath(v, "srt")).toBe(at("demo.v2.srt"));
    expect(sidecarPath(v, "edit.json")).toBe(at("demo.v2.mp4.edit.json")); // as editSpecPath writes it (#482)
    expect(sidecarPath(v, "timeline.json")).toBe(at("demo.v2.timeline.json"));
    expect(legacyIndexSidecarPath(v)).toBe(at("demo.v2.index.json"));
    // A dot in a folder name is not an extension.
    expect(sidecarPath(join("C:", "a.b", "noext"), "srt")).toBe(join("C:", "a.b", "noext.srt"));
  });

  it("legacySidecarPath gives the names from before, for every kind", () => {
    expect(legacySidecarPath(v, "events.jsonl")).toBe(at("demo.v2.events.jsonl"));
    expect(legacySidecarPath(v, "events.raw")).toBe(at("demo.v2.events.raw"));
    expect(legacySidecarPath(v, "markers.json")).toBe(at("demo.v2.markers.json"));
    expect(legacySidecarPath(v, "logs.jsonl")).toBe(at("demo.v2.logs.jsonl"));
    expect(legacySidecarPath(v, "perf.jsonl")).toBe(at("demo.v2.perf.jsonl"));
    // A file without an extension has one name either way.
    expect(legacySidecarPath(at("noext"), "perf.jsonl")).toBe(sidecarPath(at("noext"), "perf.jsonl"));
  });

  it("demo.mp4 and demo.mkv no longer share them", () => {
    const [mp4, mkv] = [at("demo.mp4"), at("demo.mkv")];
    expect(eventPaths(mp4).jsonl).not.toBe(eventPaths(mkv).jsonl);
    expect(eventPaths(mp4).raw).not.toBe(eventPaths(mkv).raw);
    expect(markersPath(mp4)).not.toBe(markersPath(mkv));
    expect(logsPath(mp4)).not.toBe(logsPath(mkv));
    expect(perfPath(mp4)).not.toBe(perfPath(mkv));
  });

  it("sharesSidecars matches same-stem files in one folder only", () => {
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "demo.mkv"))).toBe(true);
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "demo-1.mp4"))).toBe(false);
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "sub", "demo.mkv"))).toBe(false);
    if (process.platform === "win32") expect(sharesSidecars(join(dir, "Demo.mp4"), join(dir, "demo.GIF"))).toBe(true);
  });
});

describe("the stem-keyed names from before are still read (#394)", () => {
  it("existingSidecarPath prefers the full-name file, then the legacy one, then the full name", () => {
    const v = join("C:", "r", "demo.mp4");
    const own = sidecarPath(v, "perf.jsonl");
    const legacy = legacySidecarPath(v, "perf.jsonl");
    expect(existingSidecarPath(v, "perf.jsonl", () => false)).toBe(own);
    expect(existingSidecarPath(v, "perf.jsonl", (p) => p === legacy)).toBe(legacy);
    expect(existingSidecarPath(v, "perf.jsonl", () => true)).toBe(own);
  });

  it("each reader falls back to a legacy sidecar on disk", () => {
    const d = folder("legacy");
    const v = join(d, "old.mp4");
    for (const n of ["old.events.jsonl", "old.logs.jsonl", "old.perf.jsonl"]) writeFileSync(join(d, n), "");
    writeFileSync(join(d, "old.markers.json"), JSON.stringify({ markers: [{ t: 2, label: "kept", at: "2026-01-01T00:00:00Z" }] }));
    expect(eventPaths(v)).toEqual({ raw: join(d, "old.events.raw"), jsonl: join(d, "old.events.jsonl") });
    expect(logsPath(v)).toBe(join(d, "old.logs.jsonl"));
    expect(perfPath(v)).toBe(join(d, "old.perf.jsonl"));
    expect(markersPath(v)).toBe(join(d, "old.markers.json"));
    expect(readMarkers(v).map((m) => m.label)).toEqual(["kept"]);
    // A marker added to it stays in that one file.
    expect(writeMarkers(v, [])).toBe(join(d, "old.markers.json"));
    expect(existsSync(join(d, "old.mp4.markers.json"))).toBe(false);
  });

  it("a leftover legacy raw log is found too (a recording stopped by an earlier version)", () => {
    const d = folder("raw");
    writeFileSync(join(d, "rec.events.raw"), "");
    expect(eventPaths(join(d, "rec.mp4")).raw).toBe(join(d, "rec.events.raw"));
  });

  it("the full-name sidecar wins once it exists", () => {
    const d = folder("both");
    const v = join(d, "demo.mp4");
    for (const n of ["demo.events.jsonl", "demo.mp4.events.jsonl", "demo.markers.json", "demo.mp4.markers.json", "demo.perf.jsonl", "demo.mp4.perf.jsonl"]) {
      writeFileSync(join(d, n), "");
    }
    expect(eventPaths(v).jsonl).toBe(join(d, "demo.mp4.events.jsonl"));
    expect(markersPath(v)).toBe(join(d, "demo.mp4.markers.json"));
    expect(perfPath(v)).toBe(join(d, "demo.mp4.perf.jsonl"));
  });

  it("a same-stem file with its own sidecar does not read the other's", () => {
    const d = folder("pair");
    writeFileSync(join(d, "demo.mp4.events.jsonl"), "");
    expect(eventPaths(join(d, "demo.mkv")).jsonl).toBe(join(d, "demo.mkv.events.jsonl"));
  });
});

describe("recordingSidecars (#394)", () => {
  const r = (n: string) => join("C:", "r", n);
  const LEGACY = ["demo.events.jsonl", "demo.events.raw", "demo.events.raw.stop", "demo.markers.json", "demo.perf.jsonl", "demo.logs.jsonl"];

  it("lists the full-name sidecars as the file's own, even with a same-stem sibling", () => {
    const side = recordingSidecars(r("demo.gif"), ["demo.mp4", "demo.gif", "demo.gif.events.jsonl", "demo.mp4.events.jsonl"], join("C:", "e"));
    for (const n of ["events.jsonl", "events.raw", "events.raw.stop", "markers.json", "perf.jsonl", "logs.jsonl", "index.json"]) {
      expect(side.files).toContain(r(`demo.gif.${n}`));
    }
    expect(side.files.some((f) => f.includes("demo.mp4"))).toBe(false);
    expect(side.shared.some((f) => f.includes("demo.gif.") || f.includes("demo.mp4"))).toBe(false);
  });

  it("does not list stem-keyed sidecars another media file may own", () => {
    const side = recordingSidecars(r("demo.gif"), ["demo.mp4", "demo.gif", "demo.events.jsonl", "demo.markers.json"], join("C:", "e"));
    for (const n of [...LEGACY, "demo.webcam.mp4"]) {
      expect(side.files).not.toContain(r(n));
      expect(side.shared).toContain(r(n));
    }
  });

  it("lists the stem-keyed ones too when no other media file shares the stem", () => {
    const side = recordingSidecars(r("demo.mp4"), ["demo.mp4", "demo.events.jsonl", "demo.png", "demo.webcam.mp4"], join("C:", "e"));
    expect(side.files).toEqual(expect.arrayContaining([...LEGACY.map(r), r("demo.webcam.mp4"), r("demo.mp4.events.jsonl"), r("demo.mp4.markers.json")]));
    expect(side.shared).toEqual([]);
    expect(new Set(side.files).size).toBe(side.files.length);
  });
});

describe("writeRetimedSidecars into a same-stem output (#394)", () => {
  const plan = {
    timeOps: [{ op: "trim" as const, start: 5, end: 10 }],
    geometry: { sx: 1, sy: 1, ox: 0, oy: 0 },
    width: 640,
    height: 360,
    durationSec: 5,
  };
  const bodies = {
    "events.jsonl": JSON.stringify({ t: 6, type: "key", x: 1, y: 1, inFrame: true, keys: "A" }) + "\n",
    "logs.jsonl": JSON.stringify({ t: 7, source: "app", line: "x" }) + "\n",
    "perf.jsonl": JSON.stringify({ t: 8, cpu: 1 }) + "\n",
  };

  it.each([
    ["legacy (demo.events.jsonl)", "demo"],
    ["full-name (demo.mp4.events.jsonl)", "demo.mp4"],
  ])("gives the output its own sidecars and leaves the input's %s byte-identical", (_label, base) => {
    const d = folder("retime");
    const files = Object.fromEntries(Object.entries(bodies).map(([kind, body]) => [join(d, `${base}.${kind}`), body]));
    for (const [p, body] of Object.entries(files)) writeFileSync(p, body);
    const res = writeRetimedSidecars(join(d, "demo.mp4"), join(d, "demo.mkv"), plan);
    for (const [p, body] of Object.entries(files)) expect(readFileSync(p, "utf8")).toBe(body);
    expect(res.note).toBeUndefined();
    expect(res).toEqual({
      eventsPath: join(d, "demo.mkv.events.jsonl"),
      logsPath: join(d, "demo.mkv.logs.jsonl"),
      perfPath: join(d, "demo.mkv.perf.jsonl"),
    });
    expect(JSON.parse(readFileSync(res.eventsPath!, "utf8"))).toMatchObject({ t: 1, keys: "A" });
    expect(JSON.parse(readFileSync(res.logsPath!, "utf8"))).toMatchObject({ t: 2 });
    expect(JSON.parse(readFileSync(res.perfPath!, "utf8"))).toMatchObject({ t: 3 });
    // Each file now reads its own.
    expect(eventPaths(join(d, "demo.mkv")).jsonl).toBe(res.eventsPath);
    expect(eventPaths(join(d, "demo.mp4")).jsonl).toBe(join(d, `${base}.events.jsonl`));
  });
});
