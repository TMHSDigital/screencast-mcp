/**
 * Files read back from disk are checked at the read, not cast (#502): a
 * record of the wrong shape is skipped there, the way a torn line is, instead
 * of surfacing later as a TypeError or a NaN far from the file.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../utils/sessions.js";
import { INDEX_VERSION, parseIndex, searchIndex } from "../utils/recordingIndex.js";
import { parsePerfJsonl, summarizePerf } from "../utils/perf.js";
import { parseLogsJsonl } from "../utils/logTail.js";
import { parseEventsJsonl } from "../utils/events.js";
import { defined } from "./testUtils.js";

const dir = mkdtempSync(join(tmpdir(), "sc-shapes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sessions.json", () => {
  const good = { id: "rec-1", status: "stopped", outputPath: "a.mp4" };
  it("skips entries that are not session records and keeps the rest", () => {
    const path = join(dir, "sessions-mixed.json");
    writeFileSync(path, JSON.stringify([null, 7, "x", { status: "stopped" }, { id: "rec-0" }, good]));
    const store = new SessionStore(path);
    expect(store.list().map((r) => r.id)).toEqual(["rec-1"]);
    expect(store.get("rec-1")?.status).toBe("stopped");
  });
  it("keeps a record whose status this version does not know", () => {
    const path = join(dir, "sessions-newer.json");
    writeFileSync(path, JSON.stringify([{ ...good, status: "archived" }]));
    expect(new SessionStore(path).list()).toHaveLength(1);
  });
  it("treats a registry that is not a list as corrupt, like unparsable text", () => {
    const path = join(dir, "sessions-object.json");
    writeFileSync(path, JSON.stringify({ id: "rec-1", status: "stopped" }));
    expect(new SessionStore(path).list()).toEqual([]);
  });
});

describe("a recording index", () => {
  const base = { version: INDEX_VERSION, video: "rec.mp4", fingerprint: { size: 1, mtimeMs: 1, sample: "s" }, durationSec: 2, createdAt: "", sceneThreshold: 0.1, maxFrames: 10, framesRead: 1, ocr: true };
  it("can be searched when a segment has no ocr list (the issue's example)", () => {
    const index = defined(parseIndex(JSON.stringify({ ...base, segments: [{ start: 0, end: 1 }] })) ?? undefined, "index");
    expect(index.segments[0]?.ocr).toEqual([]);
    expect(searchIndex(index, "anything", { secretPattern: null }).total).toBe(0);
  });
  it("drops list entries of the wrong shape and keeps the good ones", () => {
    const index = defined(
      parseIndex(
        JSON.stringify({
          ...base,
          segments: [{ start: 0, end: 1, ocr: ["Save", 4, null], events: [{ t: 0.5, text: "click Save" }, { t: "x", text: "bad" }, "nope"], markers: "not a list" }],
        }),
      ) ?? undefined,
      "index",
    );
    const seg = defined(index.segments[0], "segment");
    expect(seg.ocr).toEqual(["Save"]);
    expect(seg.events).toEqual([{ t: 0.5, text: "click Save" }]);
    expect(seg.markers).toBeUndefined();
    expect(searchIndex(index, "Save", { secretPattern: null }).total).toBe(1);
  });
  it("is not an index when a segment has no time span", () => {
    expect(parseIndex(JSON.stringify({ ...base, segments: [{ ocr: [] }] }))).toBeNull();
    expect(parseIndex(JSON.stringify({ ...base, segments: [null] }))).toBeNull();
  });
});

describe("a perf track", () => {
  it("skips rows without the time or the machine figures, and drops a bad process figure", () => {
    const rows = [
      { t: 0, sysCpu: 10, sysMem: 40, cpu: 5, rssMB: 100 },
      { t: "1", sysCpu: 10, sysMem: 40 },
      { t: 2, sysMem: 40 },
      [1, 2, 3],
      { t: 3, sysCpu: 20, sysMem: 41, cpu: "high", rssMB: 120 },
    ];
    const samples = parsePerfJsonl(rows.map((r) => JSON.stringify(r)).join("\n") + "\n{torn");
    expect(samples.map((s) => s.t)).toEqual([0, 3]);
    expect(samples[1]).toEqual({ t: 3, sysCpu: 20, sysMem: 41, rssMB: 120 });
    const summary = summarizePerf(samples);
    expect(Object.values(summary).filter((v) => typeof v === "number" && Number.isNaN(v))).toEqual([]);
  });
});

describe("a log sidecar", () => {
  it("skips rows without a time, source and text, and drops an unknown level", () => {
    const rows = [{ t: 1, source: "app", line: "boot" }, { t: 2, source: "app" }, { t: "3", source: "app", line: "x" }, 5, { t: 4, source: "app", line: "odd", level: "fatal" }];
    expect(parseLogsJsonl(rows.map((r) => JSON.stringify(r)).join("\n"))).toEqual([
      { t: 1, source: "app", line: "boot" },
      { t: 4, source: "app", line: "odd" },
    ]);
  });
});

describe("an event log", () => {
  it("keeps an event but drops its optional fields of the wrong shape", () => {
    const rows = [
      { t: 1, type: "typing", durationSec: "2", keys: 7 },
      { t: 2, type: "wheel", x: 1, y: 2, delta: null, axis: "diagonal" },
      { t: 3, type: "down", x: 1, y: 2, button: "left" },
    ];
    const events = parseEventsJsonl(rows.map((r) => JSON.stringify(r)).join("\n"));
    expect(events).toEqual([
      { t: 1, type: "typing", x: 0, y: 0, inFrame: true },
      { t: 2, type: "wheel", x: 1, y: 2, inFrame: true },
      { t: 3, type: "down", x: 1, y: 2, inFrame: true, button: "left" },
    ]);
  });
});
