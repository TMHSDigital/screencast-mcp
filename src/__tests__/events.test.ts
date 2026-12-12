/** #118: input event log - alignment, coordinate mapping, and selection. */
import { describe, it, expect } from "vitest";
import { defined } from "./testUtils.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHookScript,
  cleanPsError,
  convertEvents,
  eventPaths,
  formatEventsJsonl,
  prepareEventPaths,
  parseEventsJsonl,
  selectEvents,
  summarizeEvents,
  eventGaps,
  normalizeEvent,
} from "../utils/events.js";
import { parseCaptureStart } from "../utils/clock.js";
import { captureFrame } from "../utils/targets.js";

const BANNER = `Input #0, gdigrab, from 'desktop':
  Duration: N/A, start: 1792936190.232363, bitrate: 1972 kb/s
  Stream #0:0: Video: bmp, bgra, 64x64, 15 fps, start 1792936190.232363
Input #1, dshow, from 'audio=Stereo Mix':
  Duration: N/A, start: 1792936191.000000, bitrate: 1411 kb/s`;

describe("parseCaptureStart", () => {
  it("reads the first input's wall-clock start in epoch ms", () => {
    expect(parseCaptureStart(BANNER)).toBe(1792936190232);
  });
  it("is null before the banner is printed", () => {
    expect(parseCaptureStart("ffmpeg version 8.0")).toBeNull();
    expect(parseCaptureStart("Input #0, gdigrab, from 'desktop':\n")).toBeNull();
  });
});

describe("typing stamped before the video or a resume (#611)", () => {
  const frame = { x: 0, y: 0, w: 100, h: 100 };
  it("keeps the part of a burst inside the video, from its start", () => {
    // Video starts at 1200 ms; the burst is stamped 1000 ms (grid) and lasts 1.5 s.
    const ev = convertEvents("1000,typing,0,0,1500\n1300,down,5,5,left", { startMs: 1200, frame, endSec: 10 });
    expect(ev.find((e) => e.type === "typing")).toMatchObject({ t: 0, durationSec: 1.3 });
  });
  it("starts a burst stamped inside a pause at the resume", () => {
    const spans = [{ startMs: 1000, offsetSec: 0, durationSec: 2 }, { startMs: 10000, offsetSec: 2 }];
    const ev = convertEvents("9700,typing,0,0,800", { startMs: 1000, frame, spans, endSec: 10 });
    expect(ev.find((e) => e.type === "typing")).toMatchObject({ t: 2, durationSec: 0.5 });
  });
});

describe("a missed-input gap that ends during a pause (#612)", () => {
  it("ends where that stretch of video did", () => {
    const frame = { x: 0, y: 0, w: 100, h: 100 };
    const spans = [{ startMs: 0, offsetSec: 0, durationSec: 10 }, { startMs: 20000, offsetSec: 10 }];
    const raw = "5000,miss,0,0\n15000,resume,0,0\n21000,down,5,5,left\n40000,down,5,5,left";
    const gaps = convertEvents(raw, { startMs: 0, frame, spans, endSec: 30 }).filter((e) => e.type === "gap");
    expect(gaps).toEqual([expect.objectContaining({ t: 5, durationSec: 5, reason: "input_not_seen" })]);
  });
});

describe("focus across a pause (#551)", () => {
  it("shows the window brought to the front while paused at the resume", () => {
    const frame = { x: 0, y: 0, w: 100, h: 100 };
    // Paused between 6 s and 20 s (epoch); the user switches app while paused.
    const spans = [{ startMs: 1000, offsetSec: 0, durationSec: 5 }, { startMs: 20000, offsetSec: 5 }];
    const raw = "500,focus,0,0,editor.exe\n3000,down,10,10,left\n8000,focus,0,0,mail.exe\n10000,focus,0,0,browser.exe\n22000,down,20,20,left";
    const focus = convertEvents(raw, { startMs: 1000, frame, spans, endSec: 10 }).filter((e) => e.type === "focus");
    expect(focus.map((e) => [e.t, e.app])).toEqual([[0, "editor.exe"], [5, "browser.exe"]]);
    // A focus logged right at the resume wins over the paused one.
    const atResume = convertEvents(`${raw}\n20000,focus,0,0,term.exe`, { startMs: 1000, frame, spans, endSec: 10 }).filter((e) => e.type === "focus");
    expect(atResume.map((e) => e.app)).toEqual(["editor.exe", "term.exe"]);
  });
});

describe("convertEvents", () => {
  const frame = { x: 100, y: 50, w: 640, h: 360 };
  const raw = [
    "1000.0,move,90,60,", // before the first frame: dropped
    "1500.4,down,300,250,left",
    "1520.0,up,300,250,left",
    "1600.0,wheel,300,250,v:-2",
    "1700.0,wheel,300,250,h:1",
    "1800.0,key,800,500,",
    "1900.0,key,300,250,Ctrl+S",
    "1950.0,down,300,250,right",
    "9000.0,move,300,250,", // after endSec: dropped
    "1990.0,mo", // torn last line
    "abc,move,1,2,",
  ].join("\n");
  const events = convertEvents(raw, { startMs: 1250, frame, endSec: 5 });

  it("reads a long session's log without endSec (#488)", () => {
    // 400k moves 40 ms apart: a Math.max spread over them throws RangeError.
    const lines = Array.from({ length: 400_000 }, (_, i) => `${1250 + i * 40}.0,move,300,250,`).join("\n");
    const long = convertEvents(lines, { startMs: 1250, frame });
    expect(long.length).toBeGreaterThan(100_000);
  });
  it("times events from the first frame and drops ones outside the video", () => {
    expect(events.map((e) => e.t)).toEqual([0.25, 0.27, 0.35, 0.45, 0.55, 0.65, 0.7]);
  });
  it("maps desktop pixels to video pixels and flags the off-frame ones", () => {
    expect(events[0]).toMatchObject({ type: "down", button: "left", x: 200, y: 200, inFrame: true });
    expect(events[4]).toMatchObject({ type: "key", x: 700, y: 450, inFrame: false });
    expect(defined(events[4]).keys).toBeUndefined();
  });
  it("keeps wheel direction and chords", () => {
    expect(events[2]).toMatchObject({ type: "wheel", axis: "vertical", delta: -2 });
    expect(events[3]).toMatchObject({ axis: "horizontal", delta: 1 });
    expect(events[5]?.keys).toBe("Ctrl+S");
    expect(events[6]?.button).toBe("right");
  });
  it("round-trips through JSONL and selects by time, type, and frame", () => {
    const back = parseEventsJsonl(formatEventsJsonl(events) + "{torn");
    expect(back).toEqual(events);
    expect(selectEvents(back, { types: ["down"] }).map((e) => e.t)).toEqual([0.25, 0.7]);
    expect(selectEvents(back, { from: 0.3, to: 0.6 })).toHaveLength(3);
    expect(selectEvents(back, { types: ["key"], inFrameOnly: true })).toHaveLength(1);
    expect(summarizeEvents(back)).toEqual({ clicks: 2, scrolls: 2, shortcuts: 2 });
  });
});

describe("eventPaths", () => {
  it("sits next to the recording", () => {
    expect(eventPaths("C:/rec/rec-1.mp4")).toEqual({ raw: "C:/rec/rec-1.mp4.events.raw", jsonl: "C:/rec/rec-1.mp4.events.jsonl" });
    expect(eventPaths("C:/a.b/clip").jsonl).toBe("C:/a.b/clip.events.jsonl");
  });
});

describe("prepareEventPaths (#185)", () => {
  it("refuses an existing event log without overwrite, and clears a stale raw log with it", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-evpaths-"));
    try {
      const paths = eventPaths(join(dir, "clip.mp4"));
      expect(() => prepareEventPaths(paths)).not.toThrow();
      writeFileSync(paths.jsonl, "{}\n");
      expect(() => prepareEventPaths(paths)).toThrow(/Event log already exists: .*clip\.mp4\.events\.jsonl.*overwrite: true/);
      rmSync(paths.jsonl);
      writeFileSync(paths.raw, "1.0,click,0,0,left\n");
      expect(() => prepareEventPaths(paths, false)).toThrow(/clip\.mp4\.events\.raw/);
      prepareEventPaths(paths, true);
      expect(existsSync(paths.raw)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hook helper script", () => {
  it("passes the path as base64 and only a 0/1 mode, so nothing is spliced into code", () => {
    const s = buildHookScript("C:/x/it's \"odd\".events.raw", "shortcuts", 4242);
    expect(s).toContain(Buffer.from("C:/x/it's \"odd\".events.raw").toString("base64"));
    expect(s).toContain("[bool]1, 4242)");
    expect(buildHookScript("p", "masked", 1)).toContain("[bool]0, 1)");
    expect(s).not.toMatch(/__PATH__|__MODE__|__PARENT__/);
  });
  it("loads both helper types through the compiled-shim cache (#472)", () => {
    const s = buildHookScript("p", "masked", 1, { elements: true }, "C:/cache");
    expect(s).toMatch(/\$__dll=Join-Path \$__dir 'ScEvents-[0-9a-f]{12}\.dll'/);
    expect(s).toMatch(/\$__dll=Join-Path \$__dir 'ScElems-[0-9a-f]{12}\.dll'/);
    expect(s).toContain("-ReferencedAssemblies $refs");
    // UI Automation is loaded before ScElems, and ScElems before it is used.
    expect(s.indexOf("UIAutomationClient")).toBeLessThan(s.indexOf("'ScElems-"));
    expect(s.indexOf("'ScElems-")).toBeLessThan(s.indexOf("[ScEvents]::Describer="));
    expect(s).not.toMatch(/__SCEVENTS__|__SCELEMS__|__ELEMS__/);
    // The same source gives the same DLL name, so later starts skip the compiler.
    const name = (x: string) => /'ScEvents-([0-9a-f]{12})\.dll'/.exec(x)![1];
    expect(name(buildHookScript("q", "shortcuts", 2, {}, "C:/cache"))).toBe(name(s));
    expect(buildHookScript("p", "masked", 1, {}, "C:/cache")).not.toContain("ScElems");
  });
  it("names keys only inside a Ctrl/Alt/Win chord, never plain typing or AltGr", () => {
    const s = buildHookScript("p", "shortcuts", 1);
    expect(s).toContain("if(sc&&!Down(0xA5))"); // right Alt = AltGr: stay masked
    expect(s).toContain("if((ctl||alt||win)&&nm!=null&&!(ctl&&alt&&!win&&Types(k,sh)))"); // AltGr layouts (#210)
  });
  it("logs plain typing as bursts and does no file I/O inside the hooks (#210)", () => {
    const s = buildHookScript("p", "masked", 1);
    expect(s).toContain("if(chord.Length>0)Put(\"key\",cx,cy,chord);else Typed();");
    const hooks = s.slice(s.indexOf("static IntPtr Mouse("), s.indexOf("public static void Run("));
    expect(hooks).not.toMatch(/w\.Write|Drain\(|Flush\(/);
    expect(s).not.toContain("AutoFlush=true");
    expect(s).toContain('Pump(path+".stop")');
    expect(s).toContain("held.Remove(vk)"); // stuck keys are released by the pump
  });
});

describe("typing bursts and gaps (#210)", () => {
  const frame = { x: 0, y: 0, w: 640, h: 360 };
  it("turns typing lines into bursts with a length and no per-key times", () => {
    const raw = ["1500.0,typing,10,20,1500", "2000.0,hb,0,0,", "3000.0,hb,0,0,"].join("\n");
    const ev = convertEvents(raw, { startMs: 1000, frame, endSec: 3 });
    expect(ev).toEqual([{ t: 0.5, type: "typing", x: 10, y: 20, inFrame: true, durationSec: 1.5 }]);
    expect(summarizeEvents(ev)).toEqual({ typingBursts: 1 });
  });
  it("marks input the hooks missed, until they resume or the recording ends", () => {
    const raw = ["2000.0,miss,5,5,", "4500.0,resume,5,5,", "6000.0,miss,5,5,"].join("\n");
    const ev = convertEvents(raw, { startMs: 1000, frame, endSec: 7 });
    expect(eventGaps(ev)).toEqual([
      { t: 1, durationSec: 2.5, reason: "input_not_seen" },
      { t: 5, durationSec: 2, reason: "input_not_seen" },
    ]);
  });
  it("marks a stalled or stopped helper from its heartbeat", () => {
    const beats = [1000, 2000, 3000, 8000, 9000].map((t) => `${t}.0,hb,0,0,`).join("\n");
    const ev = convertEvents(beats, { startMs: 1000, frame, endSec: 20 });
    expect(eventGaps(ev)).toEqual([
      { t: 2, durationSec: 5, reason: "helper_stalled" },
      { t: 8, durationSec: 12, reason: "helper_stopped" },
    ]);
    expect(summarizeEvents(ev)).toEqual({ gaps: 2 });
  });
  it("adds no gaps to logs from helpers without a heartbeat", () => {
    expect(eventGaps(convertEvents("1500.4,down,1,1,left", { startMs: 1000, frame, endSec: 60 }))).toEqual([]);
  });
});

describe("cleanPsError", () => {
  it("pulls the error text out of PowerShell's CLIXML", () => {
    const clixml = '#< CLIXML\n<Objs><S S="Error">Add-Type : boom_x000D__x000A_</S><S S="Error">a &gt; b_x000D__x000A_</S></Objs>';
    expect(cleanPsError(clixml)).toBe("Add-Type : boom\na > b");
    expect(cleanPsError("  plain  ")).toBe("plain");
  });
});

describe("captureFrame", () => {
  const monitors = [
    { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, x: -1280, y: 0, width: 1280, height: 1025, primary: false },
  ];
  it("is the region, a monitor's bounds, or the virtual desktop, at the encoded size", () => {
    expect(captureFrame({ kind: "region", x: 10, y: 20, w: 301, h: 201 }, [])).toEqual({ x: 10, y: 20, w: 300, h: 200 });
    expect(captureFrame({ kind: "monitor", index: 1 }, monitors)).toEqual({ x: -1280, y: 0, w: 1280, h: 1024 });
    expect(captureFrame({ kind: "full" }, monitors)).toEqual({ x: -1280, y: 0, w: 3200, h: 1080 });
  });
  it("rounds an odd-sized virtual desktop down to the encoded size (#226)", () => {
    const odd = [{ index: 0, x: 0, y: 0, width: 1921, height: 1081, primary: true }];
    expect(captureFrame({ kind: "full" }, odd)).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
  });
});

describe("caller-written event logs (#437)", () => {
  it("fills in inFrame and a key event's position, keeping the rest", () => {
    expect(normalizeEvent({ t: 1.5, type: "down", x: 10, y: 20, button: "left" })).toEqual({ t: 1.5, type: "down", x: 10, y: 20, inFrame: true, button: "left" });
    expect(normalizeEvent({ t: 2, type: "key", keys: "Ctrl+S" })).toEqual({ t: 2, type: "key", keys: "Ctrl+S", x: 0, y: 0, inFrame: true });
    expect(normalizeEvent({ t: 1, type: "move", x: 5, y: 5, inFrame: false })?.inFrame).toBe(false);
  });
  it("keeps only the fields an event has", () => {
    expect(normalizeEvent({ t: 1, type: "key", keys: "x", payload: "other data", nested: { a: 1 } })).toEqual({ t: 1, type: "key", keys: "x", x: 0, y: 0, inFrame: true });
    const click = normalizeEvent({ t: 2, type: "down", x: 1, y: 2, button: "left", element: { role: "Button", name: "Save", extra: "no", automationId: 7 } });
    expect(click?.element).toEqual({ role: "Button", name: "Save" });
    expect(normalizeEvent({ t: 3, type: "wheel", x: 1, y: 1, delta: -120, axis: "vertical" })).toMatchObject({ delta: -120, axis: "vertical" });
    expect(normalizeEvent({ t: 4, type: "focus", app: "a.exe", title: "T", element: "not an object" })).toEqual({ t: 4, type: "focus", app: "a.exe", title: "T", x: 0, y: 0, inFrame: true });
  });
  it("drops lines without a time, a known type, or a pointer position", () => {
    expect(normalizeEvent({ type: "down", x: 1, y: 1 })).toBeNull();
    expect(normalizeEvent({ t: 1, type: "tap", x: 1, y: 1 })).toBeNull();
    expect(normalizeEvent({ t: 1, type: "down" })).toBeNull();
    expect(normalizeEvent("down")).toBeNull();
  });
  it("reads a hand-written log, skipping the bad lines", () => {
    const text = ['{"t":0.5,"type":"move","x":100,"y":80}', '{"t":1,"type":"down","x":120,"y":90}', "not json", '{"t":"x","type":"up"}', '{"t":1.1,"type":"up","x":120,"y":90}'].join("\n");
    expect(parseEventsJsonl(text).map((e) => e.type)).toEqual(["move", "down", "up"]);
  });
});
