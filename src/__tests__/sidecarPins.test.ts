// Every sidecar's file name, as the code that writes it builds it (#482).
// Renaming one strands the files recordings already have, so a change here
// should be deliberate: these are the names on disk today.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sidecarPath, legacySidecarPath } from "../utils/sidecars.js";
import { editSpecPath } from "../utils/editSpec.js";
import { fallbackIndexPath, indexSidecarPath, legacyIndexSidecarPath } from "../utils/recordingIndex.js";
import { markersPath } from "../utils/chapters.js";
import { perfPath } from "../utils/perf.js";
import { logsPath } from "../utils/logTail.js";
import { eventPaths } from "../utils/events.js";
import { partsDir, webcamOutputPath } from "../utils/pause.js";
import { wgcStopFile } from "../utils/wgc.js";

let dir: string;
let video: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sc-names-"));
  video = join(dir, "demo.mp4");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const name = (p: string) => p.slice(dir.length + 1);

describe("sidecar names (#482)", () => {
  it("names each sidecar of a new recording", () => {
    expect(name(eventPaths(video).jsonl)).toBe("demo.mp4.events.jsonl");
    expect(name(eventPaths(video).raw)).toBe("demo.mp4.events.raw");
    expect(name(markersPath(video))).toBe("demo.mp4.markers.json");
    expect(name(perfPath(video))).toBe("demo.mp4.perf.jsonl");
    expect(name(logsPath(video))).toBe("demo.mp4.logs.jsonl");
    expect(name(indexSidecarPath(video))).toBe("demo.mp4.index.json");
    expect(name(legacyIndexSidecarPath(video))).toBe("demo.index.json");
    expect(name(editSpecPath(video))).toBe("demo.mp4.edit.json");
    expect(name(sidecarPath(video, "timeline.json"))).toBe("demo.timeline.json");
    expect(name(sidecarPath(video, "srt"))).toBe("demo.srt");
    expect(name(webcamOutputPath(video))).toBe("demo.webcam.mp4");
    expect(name(partsDir(video))).toBe("demo.mp4.parts");
    expect(name(wgcStopFile(video))).toBe("demo.mp4.stop");
    expect(fallbackIndexPath(video, join(dir, "edits"))).toMatch(/[\\/]edits[\\/]indexes[\\/]demo-[0-9a-f]{12}\.index\.json$/);
  });

  it("knows the stem-keyed names from before #394", () => {
    expect(name(legacySidecarPath(video, "events.jsonl"))).toBe("demo.events.jsonl");
    expect(name(legacySidecarPath(video, "markers.json"))).toBe("demo.markers.json");
  });

  it("names the registry's edit and index sidecars as their writers do", () => {
    expect(sidecarPath(video, "edit.json")).toBe(editSpecPath(video));
    expect(sidecarPath(video, "index.json")).toBe(indexSidecarPath(video));
  });
});
