/** #402: clip windows relative to markers. */
import { describe, it, expect } from "vitest";
import { markerTime, markerSpan } from "../utils/chapters.js";
import { markerWindow, clipWindow } from "../utils/bugReport.js";

const M = [{ t: 12, label: "Login" }, { t: 40.5, label: "Crash" }];

describe("markerTime", () => {
  it("finds a label ignoring case and outer spaces", () => {
    expect(markerTime(M, " crash ")).toBe(40.5);
  });
  it("lists the labels there are when none matches, and says when there are none", () => {
    expect(() => markerTime(M, "boom")).toThrow('No marker "boom". Markers: "Login", "Crash".');
    expect(() => markerTime([], "boom")).toThrow(/has no markers or chapters/);
  });
});

describe("markerSpan", () => {
  it("passes plain times through without reading markers", async () => {
    expect(await markerSpan("nowhere.mp4", { start: 1, end: 2 })).toEqual({ start: 1, end: 2 });
    expect(await markerSpan("nowhere.mp4", {})).toEqual({});
  });
  it("refuses a marker and a plain time for the same end", async () => {
    await expect(markerSpan("x.mp4", { start: 1, startMarker: "a" })).rejects.toThrow(/start or startMarker/);
    await expect(markerSpan("x.mp4", { duration: 1, endMarker: "a" })).rejects.toThrow(/endMarker, not both/);
  });
});

describe("markerWindow", () => {
  it("clips around a named marker, with before/after", () => {
    expect(markerWindow(M, { marker: "crash" })).toEqual({ start: 20.5, end: 50.5 });
    expect(markerWindow(M, { marker: "Login", before: 30, after: 2 })).toEqual({ start: 0, end: 14 });
  });
  it("defaults to the only marker when no window is given, and says so", () => {
    const w = markerWindow([M[1]!], {});
    expect(w).toMatchObject({ start: 20.5, end: 50.5 });
    expect(w?.note).toContain('only marker, "Crash" at 40.5s');
    expect(clipWindow(45, w!)).toEqual({ start: 20.5, end: 45 });
  });
  it("leaves the window alone with several markers, or when one was asked for", () => {
    expect(markerWindow(M, {})).toBeNull();
    expect(markerWindow([M[0]!], { clipSec: 10 })).toBeNull();
    expect(markerWindow([M[0]!], { start: 3 })).toBeNull();
  });
  it("refuses marker with start/end, and before/after without marker", () => {
    expect(() => markerWindow(M, { marker: "Crash", start: 1 })).toThrow(/marker or start\/end/);
    expect(() => markerWindow(M, { before: 5 })).toThrow(/go with marker/);
  });
});
