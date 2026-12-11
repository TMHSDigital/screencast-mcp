/**
 * The zoom tool's planned mode through the MCP handler (#543): zoom planned
 * from logged clicks or from screen changes, the empty plans, the event-log
 * errors, the ring cap, and click rings rendered by real ffmpeg. Clips are
 * lavfi sources and event logs are written by hand; nothing is captured.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, probeMedia, runFfmpeg } from "../utils/ffmpeg.js";
import { eventPaths, formatEventsJsonl, type InputEvent } from "../utils/events.js";
import { MAX_RINGS } from "../utils/zoom.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

const click = (t: number, x: number, y: number): InputEvent => ({ t, type: "down", x, y, inFrame: x >= 0 && y >= 0 && x < 320 && y < 240, button: "left" });

describe.skipIf(!AVAILABLE)("zoom planned mode through the handler (#543)", { timeout: 180_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "sc-zoom-"));
  const clip = (name: string) => join(home, name);
  let client: Client;

  beforeAll(async () => {
    process.env.SCREENCAST_HOME = home;
    const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
    // A still gray screen, and one where a small box appears in a corner at 1.5 s.
    for (const name of ["static.mp4", "clicked.mp4", "outside.mp4", "many.mp4", "nolog.mp4"]) {
      await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=15:d=4", ...enc, clip(name)]);
    }
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=15:d=4", "-vf", "drawbox=x=230:y=170:w=60:h=40:color=white:t=fill:enable='gte(t,1.5)'", ...enc, clip("change.mp4")]);
    writeFileSync(eventPaths(clip("clicked.mp4")).jsonl, formatEventsJsonl([click(1, 60, 50), click(2.5, 250, 180)]));
    writeFileSync(eventPaths(clip("outside.mp4")).jsonl, formatEventsJsonl([click(1, -50, 400), click(2, 900, 10)]));
    writeFileSync(eventPaths(clip("many.mp4")).jsonl, formatEventsJsonl(Array.from({ length: MAX_RINGS + 1 }, (_, i) => click(0.01 * i, 100, 100))));
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "zoom-test", version: "0" });
    await client.connect(b);
  }, 60_000);
  afterAll(async () => {
    await client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "zoom", arguments: args });
    return {
      isError: res.isError === true,
      text: (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      data: res.structuredContent as Record<string, unknown>,
    };
  };
  const edits = () => (existsSync(join(home, "edits")) ? readdirSync(join(home, "edits")) : []);

  it("plans from the clicks in the event log beside the input", async () => {
    const r = await call({ input: clip("clicked.mp4"), dryRun: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ planned: true, follow: "clicks" });
    expect((r.data.keyframes as unknown[]).length).toBeGreaterThan(0);
  });

  it("plans from screen changes without a log, and writes nothing for a still screen", async () => {
    const r = await call({ input: clip("change.mp4"), dryRun: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.follow).toBe("changes");
    expect((r.data.keyframes as unknown[]).length).toBeGreaterThan(0);
    const before = edits();
    const still = await call({ input: clip("static.mp4") });
    expect(still.data.keyframes).toEqual([]);
    expect(still.data.note).toContain("No localised changes");
    expect(edits()).toEqual(before);
  });

  it("writes nothing when every click is outside the frame", async () => {
    // Without follow, such a log falls back to screen changes; asked to follow clicks, there is nothing to plan.
    const r = await call({ input: clip("outside.mp4"), follow: "clicks" });
    expect(r.data.keyframes).toEqual([]);
    expect(r.data.note).toContain("no clicks inside the frame");
  });

  it("names the event log it looked for, or the one passed that is missing", async () => {
    const r = await call({ input: clip("nolog.mp4"), follow: "clicks" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`looked for ${eventPaths(clip("nolog.mp4")).jsonl}`);
    const missing = join(home, "missing.events.jsonl");
    expect((await call({ input: clip("nolog.mp4"), events: missing })).text).toContain(`No event log at ${missing}.`);
  });

  it("refuses more clicks than rings before any encode, and a bad ring color", async () => {
    const before = edits();
    const r = await call({ input: clip("many.mp4"), highlightClicks: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${MAX_RINGS + 1} clicks is more than ${MAX_RINGS} rings`);
    expect(edits()).toEqual(before);
    const color = await call({ input: clip("clicked.mp4"), highlightClicks: true, highlightColor: "not-a-color" });
    expect(color.isError).toBe(true);
    expect(color.text).toMatch(/highlightColor/);
  });

  it("draws click rings into a zoom of the same length", async () => {
    const r = await call({ input: clip("clicked.mp4"), highlightClicks: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.ringedClicks).toBe(2);
    const out = await probeMedia(r.data.outputPath as string);
    expect(out.durationSec).toBeCloseTo(4, 0);
  });
});
