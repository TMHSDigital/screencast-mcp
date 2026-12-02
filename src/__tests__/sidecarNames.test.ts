/**
 * Stem-keyed sidecars (#394): one helper builds every name (unchanged from
 * before), a delete leaves the sidecars another same-stem file may own, and a
 * pipeline output named like its input leaves the input's sidecars alone.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { markersPath } from "../utils/chapters.js";
import { eventPaths } from "../utils/events.js";
import { logsPath } from "../utils/logTail.js";
import { perfPath } from "../utils/perf.js";
import { legacyIndexSidecarPath } from "../utils/recordingIndex.js";
import { recordingSidecars } from "../utils/recordingFiles.js";
import { sharesSidecars, sidecarPath } from "../utils/sidecars.js";
import { writeRetimedSidecars } from "../utils/sidecarRetime.js";

const dir = mkdtempSync(join(tmpdir(), "sc-sidecar-names-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sidecar names (#394)", () => {
  it("are the names every builder produced before the helper", () => {
    const v = join("C:", "r", "demo.v2.mp4");
    const at = (name: string) => join("C:", "r", name);
    expect(eventPaths(v)).toEqual({ raw: at("demo.v2.events.raw"), jsonl: at("demo.v2.events.jsonl") });
    expect(markersPath(v)).toBe(at("demo.v2.markers.json"));
    expect(logsPath(v)).toBe(at("demo.v2.logs.jsonl"));
    expect(perfPath(v)).toBe(at("demo.v2.perf.jsonl"));
    expect(legacyIndexSidecarPath(v)).toBe(at("demo.v2.index.json"));
    expect(sidecarPath(v, "srt")).toBe(at("demo.v2.srt"));
    // A dot in a folder name is not an extension.
    expect(sidecarPath(join("C:", "a.b", "noext"), "srt")).toBe(join("C:", "a.b", "noext.srt"));
  });

  it("sharesSidecars matches same-stem files in one folder only", () => {
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "demo.mkv"))).toBe(true);
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "demo-1.mp4"))).toBe(false);
    expect(sharesSidecars(join(dir, "demo.mp4"), join(dir, "sub", "demo.mkv"))).toBe(false);
    if (process.platform === "win32") expect(sharesSidecars(join(dir, "Demo.mp4"), join(dir, "demo.GIF"))).toBe(true);
  });
});

describe("recordingSidecars with a same-stem sibling (#394)", () => {
  const r = (n: string) => join("C:", "r", n);

  it("does not list sidecars another media file may own", () => {
    const side = recordingSidecars(r("demo.gif"), ["demo.mp4", "demo.gif", "demo.events.jsonl", "demo.markers.json"], join("C:", "e"));
    for (const n of ["demo.events.jsonl", "demo.events.raw", "demo.markers.json", "demo.perf.jsonl", "demo.logs.jsonl", "demo.webcam.mp4"]) {
      expect(side.files).not.toContain(r(n));
      expect(side.shared).toContain(r(n));
    }
    // Full-name sidecars are still its own.
    expect(side.files).toContain(`${r("demo.gif")}.index.json`);
  });

  it("lists them when no other media file shares the stem", () => {
    const side = recordingSidecars(r("demo.mp4"), ["demo.mp4", "demo.events.jsonl", "demo.png", "demo.webcam.mp4"], join("C:", "e"));
    expect(side.files).toEqual(expect.arrayContaining([r("demo.events.jsonl"), r("demo.markers.json"), r("demo.webcam.mp4")]));
    expect(side.shared).toEqual([]);
  });
});

describe("writeRetimedSidecars into a same-stem output (#394)", () => {
  it("leaves the input's events, logs and perf byte-identical", () => {
    const input = join(dir, "demo.mp4");
    const files = {
      [join(dir, "demo.events.jsonl")]: JSON.stringify({ t: 3, type: "key", x: 1, y: 1, inFrame: true, keys: "A" }) + "\n",
      [join(dir, "demo.logs.jsonl")]: JSON.stringify({ t: 4, source: "app", line: "x" }) + "\n",
      [join(dir, "demo.perf.jsonl")]: JSON.stringify({ t: 6, cpu: 1 }) + "\n",
    };
    for (const [p, body] of Object.entries(files)) writeFileSync(p, body);
    const res = writeRetimedSidecars(input, join(dir, "demo.mkv"), {
      timeOps: [{ op: "trim", start: 5, end: 10 }],
      geometry: { sx: 1, sy: 1, ox: 0, oy: 0 },
      width: 640,
      height: 360,
      durationSec: 5,
    });
    for (const [p, body] of Object.entries(files)) expect(readFileSync(p, "utf8")).toBe(body);
    expect(res.eventsPath).toBeUndefined();
    expect(res.note).toMatch(/base name/);
  });
});
