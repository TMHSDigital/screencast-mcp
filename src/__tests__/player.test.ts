/**
 * #128: the MCP Apps review player - the resource, the tool links, the frames
 * it is fed, and the page's protocol. Through a real MCP client over an
 * in-memory transport; player_frames needs ffmpeg. The page's own script runs
 * in jsdom against a fake host (#243).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { defined } from "./testUtils.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JSDOM } from "jsdom";

const home = mkdtempSync(join(tmpdir(), "screencast-player-"));
process.env.SCREENCAST_HOME = home;
const { register: registerReview, playerHtml, playerTracks } = await import("../tools/reviewRecording.js");
const { register: registerStop } = await import("../tools/stopRecording.js");
const { register: registerAddMarker } = await import("../tools/addMarker.js");
const { buildChapters, markerPoints, readMarkers } = await import("../utils/chapters.js");
const {
  buildPlayerFramesArgs, parsePlayerFrameLog, pickPlayerFrames, playerFramePlan, splitJpegs, clientSupportsApps,
  playerSecretScan, SECRET_KINDS,
  playerClicks, playerCaptions, MAX_PLAYER_CLICKS, MAX_PLAYER_CAPTIONS, MAX_PLAYER_CLICK_NAME, MAX_PLAYER_CAPTION_CHARS,
  PLAYER_URI, MCP_APP_MIME, MCP_APPS_EXTENSION,
} = await import("../utils/player.js");
const { eventPaths, formatEventsJsonl } = await import("../utils/events.js");
const { sidecarPath } = await import("../utils/sidecars.js");
const { DEFAULT_SECRET_PATTERN } = await import("../utils/secrets.js");
const { MAX_QUERY_LENGTH } = await import("../utils/ocr.js");

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const hasFfmpeg = spawnSync(FFMPEG, ["-version"]).status === 0 && spawnSync(FFPROBE, ["-version"]).status === 0;

type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
interface FramesMeta { durationSec: number; width: number; frameTimes: number[]; intervalSec: number; sceneFrames: number[] }

describe("player helpers", () => {
  it("plans an even grid of up to 4 frames a second, capped, with a scene-frame gap", () => {
    expect(playerFramePlan(6)).toEqual({ count: 24, intervalSec: 0.25, sceneGapSec: 0.25 });
    expect(playerFramePlan(600)).toEqual({ count: 120, intervalSec: 5, sceneGapSec: 1.25 });
    expect(playerFramePlan(600, 300).count).toBe(300);
    expect(playerFramePlan(0.1).count).toBe(1);
    expect(() => playerFramePlan(0)).toThrow(/no duration/);
  });
  it("reads each frame's real time and kind from the metadata log, keeping the strongest scene frames (#232)", () => {
    const log = [
      "frame:0    pts:0       pts_time:0", "kind=grid",
      "frame:1    pts:1000    pts_time:1.033", "lavfi.scene_score=0.020000", "kind=scene",
      "frame:2    pts:5000    pts_time:5", "kind=grid",
      "frame:3    pts:6000    pts_time:6.5", "lavfi.scene_score=0.400000", "kind=scene",
    ].join("\r\n");
    const frames = parsePlayerFrameLog(log);
    expect(frames).toEqual([
      { timeSec: 0, scene: false, score: 0 },
      { timeSec: 1.033, scene: true, score: 0.02 },
      { timeSec: 5, scene: false, score: 0 },
      { timeSec: 6.5, scene: true, score: 0.4 },
    ]);
    expect(pickPlayerFrames(frames, 5)).toEqual([0, 1, 2, 3]);
    expect(pickPlayerFrames(frames, 1)).toEqual([0, 2, 3]);
    expect(pickPlayerFrames(frames, 0)).toEqual([0, 2]);
  });
  it("builds a grid branch and a scene branch, logging to an escaped path", () => {
    const a = buildPlayerFramesArgs("in.mp4", playerFramePlan(600), 640, "C:/Temp/f.txt");
    const vf = a[a.indexOf("-vf") + 1];
    expect(vf).toContain("floor((t-start_t)/5)");
    expect(vf).toMatch(/gt\(scene.,0\.01\)/);
    expect(vf).toContain("t-prev_selected_t");
    expect(vf).toMatch(/interleave,metadata=print:file=C.+:\/Temp\/f\.txt$/);
  });
  it("detects MCP Apps support from the client's capabilities (#242)", () => {
    expect(clientSupportsApps(undefined)).toBe(false);
    expect(clientSupportsApps({})).toBe(false);
    expect(clientSupportsApps({ extensions: { [MCP_APPS_EXTENSION]: {} } })).toBe(true);
    expect(clientSupportsApps({ extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } })).toBe(true);
    expect(clientSupportsApps({ extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: ["text/x-other"] } } })).toBe(false);
    expect(clientSupportsApps({ experimental: { [MCP_APPS_EXTENSION]: {} } })).toBe(true);
  });
  describe("click and caption tracks (#378)", () => {
    /** An hour of logged input: a press every 0.36 s (10 000 of them), each with its release and a move. */
    const busyLog = () =>
      Array.from({ length: 10_000 }, (_, i) => {
        const t = Math.round(i * 360) / 1000;
        const at = { x: (i * 7) % 1920, y: (i * 3) % 1080, inFrame: true };
        return [
          { t, type: "move" as const, ...at },
          { t, type: "down" as const, button: "left", ...at, element: { role: "Button", name: `Item ${i}` } },
          { t: t + 0.05, type: "up" as const, button: "left", ...at },
        ];
      }).flat();

    it("keeps a 10 000-click log to a bounded number of ticks, spread over the whole recording", () => {
      const { clicks, total } = playerClicks(busyLog(), 3600);
      expect(total).toBe(10_000);
      expect(clicks).toHaveLength(MAX_PLAYER_CLICKS);
      expect(JSON.stringify(clicks).length).toBeLessThan(25_000);
      expect(clicks[0]).toEqual({ t: 0, button: "left", x: 0, y: 0, name: "Item 0" });
      expect(defined(clicks.at(-1)).t).toBeGreaterThan(3500);
      expect(clicks.map((c) => c.t)).toEqual([...clicks.map((c) => c.t)].sort((a, b) => a - b));
      // Thinned evenly: no stretch of the hour is left without a tick.
      const gaps = clicks.slice(1).map((c, i) => c.t - defined(clicks[i]).t);
      expect(Math.max(...gaps)).toBeLessThan(13);
    });

    it("keeps presses only, drops the ones past the video's end, and hides the position of one outside the frame", () => {
      const { clicks, total } = playerClicks(
        [
          { t: 5, type: "down", x: 10.4, y: 20.6, inFrame: true, button: "right", element: { role: "MenuItem" } },
          { t: 1, type: "down", x: -40, y: 9000, inFrame: false, button: "left", element: { role: "Edit", name: `  ${"n".repeat(200)}  ` } },
          { t: 2, type: "key", x: 0, y: 0, inFrame: true },
          { t: 3, type: "up", x: 1, y: 1, inFrame: true, button: "left" },
          { t: 99, type: "down", x: 1, y: 1, inFrame: true, button: "left" },
        ],
        10,
      );
      expect(total).toBe(2);
      expect(clicks).toEqual([
        { t: 1, button: "left", name: `${"n".repeat(MAX_PLAYER_CLICK_NAME - 3)}...` },
        { t: 5, button: "right", x: 10, y: 21, name: "MenuItem" },
      ]);
      expect(playerClicks([], 10)).toEqual({ clicks: [], total: 0 });
    });

    it("turns cues into one-line captions inside the video, capped in number and length", () => {
      const cues = Array.from({ length: 1000 }, (_, i) => ({ start: i * 2, end: i * 2 + 1.5, text: `Line ${i}\nsecond row ${"x".repeat(i === 1 ? 500 : 0)}` }));
      const { captions, total } = playerCaptions(cues, 1000);
      expect(total).toBe(500); // the cues starting before the video ends
      expect(captions).toHaveLength(MAX_PLAYER_CAPTIONS);
      expect(captions[0]).toEqual({ t: 0, end: 1.5, text: "Line 0 second row" });
      expect(defined(captions[1]).text).toHaveLength(MAX_PLAYER_CAPTION_CHARS);
      expect(JSON.stringify(captions).length).toBeLessThan(25_000);
      expect(playerCaptions([{ start: 9, end: 30, text: "tail" }, { start: 3, end: 3, text: "empty" }, { start: 1, end: 2, text: "  " }], 10).captions)
        .toEqual([{ t: 9, end: 10, text: "tail" }]);
    });

    it("reads both sidecars next to a recording through the shared path helpers, and adds nothing when there are none", () => {
      const video = join(home, "tracked.mp4");
      writeFileSync(video, "");
      expect(playerTracks(video, 3600)).toEqual({});
      writeFileSync(eventPaths(video).jsonl, formatEventsJsonl(busyLog() as never));
      writeFileSync(sidecarPath(video, "srt"), "1\n00:00:01,000 --> 00:00:02,500\nHello there\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond line\n");
      const tracks = playerTracks(video, 3600) as { clicks: unknown[]; clicksTotal: number; captions: unknown[] };
      expect(tracks.clicks).toHaveLength(MAX_PLAYER_CLICKS);
      expect(tracks.clicksTotal).toBe(10_000);
      expect(tracks.captions).toEqual([{ t: 1, end: 2.5, text: "Hello there" }, { t: 3, end: 4, text: "Second line" }]);
      expect(tracks).not.toHaveProperty("captionsTotal");
      expect(JSON.stringify(tracks).length).toBeLessThan(25_000); // from a log of over 2 MB
      // A torn or foreign file is skipped, not an error.
      writeFileSync(eventPaths(video).jsonl, "not json\n{\"t\":1}\n");
      writeFileSync(sidecarPath(video, "srt"), "garbage");
      expect(playerTracks(video, 3600)).toEqual({});
    });
  });

  it("splits concatenated JPEGs at their markers", () => {
    const a = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0x00, 3, 0xff, 0xd9]);
    const b = Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]);
    const parts = splitJpegs(Buffer.concat([a, b, Buffer.from([0xff, 0xd8, 7])]));
    expect(parts.map((p) => [...p])).toEqual([[...a], [...b]]); // a torn last image is dropped
  });
});

describe("review player as an MCP App (#128)", () => {
  let client: Client;
  beforeAll(async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerReview(server);
    registerStop(server);
    registerAddMarker(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client(
      { name: "c", version: "0" },
      { capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } },
    );
    await Promise.all([server.connect(a), client.connect(b)]);
    await vi.waitFor(async () => {
      expect((await client.listTools()).tools.some((t) => t.name === "player_frames")).toBe(true);
    });
  });
  afterAll(async () => {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  });

  const frames = async (input: string, width?: number) => {
    const r = await client.callTool({ name: "player_frames", arguments: { input, width } });
    expect(r.isError).toBeFalsy();
    const content = r.content as Content;
    return { meta: JSON.parse(defined(content[0]?.text)) as FramesMeta, images: content.filter((c) => c.type === "image") };
  };

  it("serves the player as a ui:// resource with the MCP App MIME type", async () => {
    const r = await client.readResource({ uri: PLAYER_URI });
    expect(r.contents[0]).toMatchObject({ uri: PLAYER_URI, mimeType: MCP_APP_MIME });
    expect((r.contents[0] as { text: string }).text).toBe(playerHtml());
    const listed = (await client.listResources()).resources.find((x) => x.uri === PLAYER_URI);
    expect(listed?.mimeType).toBe(MCP_APP_MIME);
  });

  it("links review_recording to it (not stop_recording, #242), and keeps player_frames app-only", async () => {
    const tools = (await client.listTools()).tools;
    const meta = tools.find((t) => t.name === "review_recording")?._meta as Record<string, unknown>;
    expect(meta.ui).toEqual({ resourceUri: PLAYER_URI });
    expect(meta["ui/resourceUri"]).toBe(PLAYER_URI);
    expect(tools.find((t) => t.name === "stop_recording")?._meta).toBeUndefined();
    expect(tools.find((t) => t.name === "player_frames")?._meta).toEqual({ ui: { visibility: ["app"] } });
  });

  it("the page is self-contained ASCII, with player.js inlined, and speaks the spec's methods", () => {
    const html = playerHtml();
    expect([...html].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    expect(html).not.toMatch(/(src|href)=["']https?:/); // hosts' CSP allows no outside origins
    expect(html).not.toContain('src="player.js"'); // #243: the script is inlined, not fetched
    expect(html.match(/<script>/g)).toHaveLength(1);
    for (const m of ["ui/initialize", "ui/notifications/initialized", "ui/notifications/tool-result", "tools/call", "ui/update-model-context", "ui/notifications/size-changed"]) {
      expect(html).toContain(`"${m}"`);
    }
    expect(html).toContain('"2026-01-26"');
    expect(html).toContain('callTool("pipeline"');
  });

  // These generate video with blocking ffmpeg calls; a busy machine (the rest
  // of the suite running ffmpeg in parallel) needs more than the 5 s default.
  it.skipIf(!hasFfmpeg)("labels each frame with its real pts: the first frame of every grid interval (#232, #243)", async () => {
    const src = join(home, "clip.mp4");
    spawnSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:d=3:r=30", "-pix_fmt", "yuv420p", src]);
    const { meta, images } = await frames(src, 160);
    expect(meta).toMatchObject({ durationSec: 3, width: 320, height: 180, hasAudio: false, intervalSec: 0.25 });
    expect(images).toHaveLength(meta.frameTimes.length);
    const jpeg = Buffer.from(defined(images[0]?.data), "base64");
    expect([jpeg[0], jpeg[1], jpeg.at(-2), jpeg.at(-1)]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    // Ground truth: every decoded frame's pts, from ffprobe.
    const probe = spawnSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", src], { encoding: "utf8" });
    const pts = probe.stdout.trim().split(/\r?\n/).map((l) => parseFloat(l)); // rows can end in a comma
    expect(pts).toHaveLength(90);
    const scene = new Set(meta.sceneFrames);
    const grid = meta.frameTimes.filter((_, i) => !scene.has(i));
    expect(grid).toHaveLength(12); // 3 s at 4 fps
    grid.forEach((t, k) => expect(t).toBeCloseTo(pts.find((p) => p >= k * 0.25 - 1e-6)!, 3));
    for (const t of meta.frameTimes) expect(pts.some((p) => Math.abs(p - t) < 0.0011)).toBe(true);
    expect(meta.frameTimes).toEqual([...meta.frameTimes].sort((a, b) => a - b));
    expect(meta.sceneFrames.length).toBeLessThanOrEqual(12);
    const rv = await client.callTool({ name: "review_recording", arguments: { input: src } });
    const reviewed = JSON.parse(defined((rv.content as Array<{ text: string }>)[0]).text) as { note: string };
    expect(reviewed).toMatchObject({ input: src, durationSec: 3, width: 320 });
    // The path is its own field; the suggested command line never embeds it.
    expect(reviewed.note).not.toContain(src);
    expect(reviewed.note).toContain("review <the input path");
  }, 60_000);

  it.skipIf(!hasFfmpeg)("a note the player saves with add_marker is a marker on reload and a chapter (#376)", async () => {
    const src = join(home, "noted.mp4");
    spawnSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:d=3:r=10", "-pix_fmt", "yuv420p", src]);
    // The player's own call: the file, the playhead's second, the note as the label.
    const saved = await client.callTool({ name: "add_marker", arguments: { input: src, at: 1.25, label: "Save does nothing here" } });
    expect(saved.isError).toBeFalsy();
    const { meta } = await frames(src, 160);
    expect((meta as FramesMeta & { markers: unknown }).markers).toEqual([{ t: 1.25, label: "Save does nothing here" }]);
    // chapters reads the same sidecar.
    expect(buildChapters(markerPoints(readMarkers(src)), 3)).toContainEqual({ start: 1.25, end: 3, title: "Save does nothing here" });
  }, 60_000);

  it.skipIf(!hasFfmpeg)("player_frames adds bounded click and caption tracks only when the sidecars exist (#378)", async () => {
    const plain = join(home, "plain.mp4");
    const src = join(home, "busy.mp4");
    for (const f of [plain, src]) spawnSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:d=2:r=10", "-pix_fmt", "yuv420p", f]);
    const bare = await client.callTool({ name: "player_frames", arguments: { input: plain, width: 160 } });
    const bareText = defined((bare.content as Content)[0]?.text);
    for (const k of ["clicks", "clicksTotal", "captions", "captionsTotal"]) expect(JSON.parse(bareText), k).not.toHaveProperty(k);
    // 10 000 presses inside the 2 s video, and a transcript.
    const events = Array.from({ length: 10_000 }, (_, i) => ({ t: i * 0.0002, type: "down" as const, button: "left", x: i % 160, y: i % 90, inFrame: true }));
    writeFileSync(eventPaths(src).jsonl, formatEventsJsonl(events));
    writeFileSync(sidecarPath(src, "srt"), "1\n00:00:00,200 --> 00:00:01,000\nPress Save\n");
    const r = await client.callTool({ name: "player_frames", arguments: { input: src, width: 160 } });
    const text = defined((r.content as Content)[0]?.text);
    const meta = JSON.parse(text) as { clicks: Array<{ t: number }>; clicksTotal: number; captions: unknown[] };
    expect(meta.clicks).toHaveLength(MAX_PLAYER_CLICKS);
    expect(meta.clicksTotal).toBe(10_000);
    expect(meta.captions).toEqual([{ t: 0.2, end: 1, text: "Press Save" }]);
    expect(text.length - bareText.length).toBeLessThan(20_000); // what the tracks add to the result
  }, 60_000);

  it.skipIf(!hasFfmpeg)("shows a 3 s on-screen change in a 10-minute recording that the 5 s grid misses (#232)", async () => {
    const src = join(home, "long.mp4");
    // Gray for ten minutes at 2 fps, with a white "dialog" from 301 s to 304 s.
    spawnSync(FFMPEG, [
      "-v", "error", "-y", "-f", "lavfi",
      "-i", "color=c=gray:s=160x90:r=2:d=600,drawbox=x=40:y=20:w=80:h=50:c=white:t=fill:enable='between(t,301,304)'",
      "-pix_fmt", "yuv420p", src,
    ]);
    const { meta, images } = await frames(src);
    expect(meta.intervalSec).toBe(5);
    expect(meta.frameTimes.filter((t) => t % 5 === 0)).toHaveLength(120);
    const centre = (i: number) => {
      const f = join(home, `f${i}.jpg`);
      writeFileSync(f, Buffer.from(defined(images[i]?.data), "base64"));
      return spawnSync(FFMPEG, ["-v", "error", "-i", f, "-vf", "format=gray,crop=1:1:80:45", "-f", "rawvideo", "-pix_fmt", "gray", "-"]).stdout[0];
    };
    const shown = meta.frameTimes.findIndex((t) => t >= 301 && t <= 304);
    expect(shown).toBeGreaterThan(0);
    expect(meta.sceneFrames).toContain(shown);
    expect(centre(shown)).toBeGreaterThan(200); // the dialog is in the frame
    expect(centre(meta.frameTimes.indexOf(300))).toBeLessThan(200); // the grid frame before it is not
  }, 60_000);
});

describe("the player page's script in jsdom (#243)", () => {
  // A fake host: answers ui/initialize, sends one tool result, and serves
  // player_frames (11 frames, one at a scene change) and pipeline.
  const times = [0, 1, 2, 3, 4, 4.5, 5, 6, 7, 8, 9];
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  /** What the page told the agent, one entry per ui/update-model-context. */
  interface ModelContext { content: Content; structuredContent: Record<string, unknown> }
  const contexts: ModelContext[] = [];
  /** What the stubbed find_text answers the secret scan with; null fails the call (#374). */
  let scanResult: Record<string, unknown> | null = null;
  /** The click and caption tracks player_frames adds for a recording with sidecars (#378). */
  const TRACKS = {
    clicks: [
      { t: 1.2, button: "left", x: 160, y: 90, name: "Save" },
      { t: 4.6, button: "right", x: 10, y: 20 },
      { t: 8, button: "left" }, // outside the recorded area: no position
    ],
    clicksTotal: 10_000,
    captions: [
      { t: 0.5, end: 2.4, text: "First we open the settings." },
      { t: 4.2, end: 4.4, text: "Short one." },
      { t: 6, end: 9, text: "Then press Save." },
    ],
  };
  let dom: JSDOM;
  let $: (id: string) => HTMLElement;

  beforeAll(async () => {
    dom = new JSDOM(playerHtml(), {
      runScripts: "dangerously",
      beforeParse(w) {
        // jsdom's DOMWindow is the page's window at runtime but not lib.dom's Window type.
        const source = w as unknown as Window;
        const reply = (msg: object) =>
          setTimeout(() => w.dispatchEvent(new w.MessageEvent("message", { data: { jsonrpc: "2.0", ...msg }, source })), 0);
        const text = (o: object) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
        w.postMessage = ((m: { id?: number; method: string; params: { name: string; arguments: Record<string, unknown> } }) => {
          if (m.method === "ui/initialize") reply({ id: m.id, result: {} });
          else if (m.method === "ui/notifications/initialized") {
            reply({ method: "ui/notifications/tool-result", params: text({ input: "C:/rec/clip.mp4" }) });
          } else if (m.method === "tools/call") {
            calls.push(m.params);
            if (m.params.name === "player_frames") {
              // Only the exported copy has an event log and a transcript beside it (#378).
              const tracks = m.params.arguments.input === "C:/out/clip-reviewed.mp4" ? TRACKS : {};
              const r = text({ durationSec: 10, width: 320, height: 180, frameTimes: times, intervalSec: 1, sceneFrames: [5], secretScan: playerSecretScan(), ...tracks });
              r.content.push(...times.map(() => ({ type: "image", mimeType: "image/jpeg", data: "AA==" }) as never));
              reply({ id: m.id, result: r });
            } else if (m.params.name === "find_text") {
              reply({ id: m.id, result: scanResult ? text(scanResult) : { isError: true, content: [{ type: "text", text: "OCR is not available." }] } });
            } else if (m.params.name === "add_marker") {
              const { at, label } = m.params.arguments;
              if (label === "fail me") reply({ id: m.id, result: { isError: true, content: [{ type: "text", text: "Output not allowed." }] } });
              else reply({ id: m.id, result: text({ marker: { t: at, label }, count: 1, markersPath: "C:/rec/clip.markers.json" }) });
            } else reply({ id: m.id, result: text({ outputPath: "C:/out/clip-reviewed.mp4" }) });
          } else if (m.method === "ui/update-model-context") {
            contexts.push(m.params as unknown as ModelContext);
            reply({ id: m.id, result: {} });
          } else if (m.id !== undefined) reply({ id: m.id, result: {} });
        }) as typeof w.postMessage;
        (w as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} };
        w.Element.prototype.setPointerCapture = () => {};
      },
    });
    $ = (id) => dom.window.document.getElementById(id)!;
    await vi.waitFor(() => expect($("seek").hasAttribute("aria-disabled")).toBe(false));
  });
  afterAll(() => dom.window.close());

  const key = (id: string, k: string) =>
    $(id).dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const value = (id: string) => $(id).getAttribute("aria-valuetext");

  it("loads the frames at their times and shows the sampling interval", () => {
    expect(calls[0]).toEqual({ name: "player_frames", arguments: { input: "C:/rec/clip.mp4" } });
    expect($("sampling").textContent).toBe("1 frame / 1.0s, +1 at scene changes");
    expect($("ticks").children).toHaveLength(1);
    expect(($("ticks").children[0] as HTMLElement).style.left).toBe("45%");
    expect($("seek").getAttribute("role")).toBe("slider");
    expect(value("seek")).toBe("00:00.0 of 00:10.0");
  });

  it("seeks the playhead with arrows, Page Up/Down, Home and End", () => {
    key("seek", "End");
    expect(value("seek")).toBe("00:09.0 of 00:10.0");
    expect($("seek").getAttribute("aria-valuenow")).toBe("9");
    key("seek", "Home");
    key("seek", "ArrowRight");
    expect(value("seek")).toBe("00:01.0 of 00:10.0");
    key("seek", "PageUp");
    expect(value("seek")).toBe("00:02.0 of 00:10.0");
    key("seek", "ArrowRight");
    key("seek", "ArrowRight");
    key("seek", "ArrowRight");
    expect(value("seek")).toBe("00:04.5 of 00:10.0"); // the scene-change frame
    expect($("tc").textContent).toBe("00:04.5 / 00:10.0");
  });

  it("moves the trim handles from the keyboard and keeps in <= out", () => {
    key("hIn", "ArrowRight");
    key("hIn", "ArrowRight");
    expect($("inT").textContent).toBe("2.0s");
    expect(value("hIn")).toBe("Trim start 00:02.0");
    key("hOut", "Home"); // cannot cross the start: frame 2 ends at 3 s
    expect($("outT").textContent).toBe("3.0s");
    key("hOut", "End");
    key("hOut", "ArrowLeft");
    expect($("outT").textContent).toBe("9.0s");
    expect($("lenT").textContent).toBe("7.0s kept");
    expect(($("apply") as HTMLButtonElement).disabled).toBe(false);
  });

  it("adds redaction boxes from the numeric form, clamped to the video", () => {
    const fill = (x: string, y: string, w: string, h: string) => {
      for (const [id, v] of [["bx", x], ["by", y], ["bw", w], ["bh", h]] as const) ($(id) as HTMLInputElement).value = v;
      ($("boxForm") as HTMLFormElement).requestSubmit();
    };
    expect(($("boxFields") as HTMLFieldSetElement).disabled).toBe(false);
    fill("10", "20", "50", "30");
    fill("300", "170", "100", "100");
    fill("0", "0", "2", "50");
    expect($("status").className).toBe("err");
    fill("400", "0", "10", "10");
    expect($("status").className).toBe("err");
    const items = [...$("boxList").children].map((li) => li.firstChild!.textContent);
    expect(items).toEqual([`#1 50${String.fromCharCode(0xd7)}30 at 10,20`, `#2 20${String.fromCharCode(0xd7)}10 at 300,170`]);
    defined($("boxList").querySelectorAll("button")[1]).click();
    expect($("boxList").children).toHaveLength(1);
    expect(dom.window.document.activeElement).toBe($("boxList").querySelector("button"));
  });

  it("drops a half-drawn box when the pointer is cancelled", () => {
    const stage = $("stage");
    $("draw").click();
    stage.dispatchEvent(new dom.window.MouseEvent("pointerdown", { clientX: 5, clientY: 5, bubbles: true }));
    expect(stage.querySelector(".box.draft")).not.toBeNull();
    stage.dispatchEvent(new dom.window.Event("pointercancel"));
    expect(stage.querySelector(".box.draft")).toBeNull();
    expect($("boxList").children).toHaveLength(1);
  });

  it("runs the player-wide shortcuts wherever focus is (#380)", () => {
    const doc = dom.window.document;
    const keyBody = (k: string) =>
      doc.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

    // Frame steps: J/L and ,/. move the playhead one frame at a time. The
    // playhead starts on the last trimmed frame (index 9, showing 8.0s).
    expect(value("seek")).toBe("00:08.0 of 00:10.0");
    keyBody("j");
    expect(value("seek")).toBe("00:07.0 of 00:10.0");
    keyBody("l");
    expect(value("seek")).toBe("00:08.0 of 00:10.0");
    keyBody(",");
    expect(value("seek")).toBe("00:07.0 of 00:10.0");
    keyBody(".");
    expect(value("seek")).toBe("00:08.0 of 00:10.0");

    // I/O set IN and OUT at the playhead; leave the trim at 2-9s as found.
    key("seek", "Home");
    keyBody("l");
    keyBody("i"); // playhead 1 -> IN 1.0s
    expect($("inT").textContent).toBe("1.0s");
    keyBody("l");
    keyBody("i"); // playhead 2 -> IN 2.0s
    expect($("inT").textContent).toBe("2.0s");
    key("seek", "End");
    keyBody("o"); // playhead 10 -> OUT 10.0s
    expect($("outT").textContent).toBe("10.0s");
    keyBody("j");
    keyBody("o"); // playhead 9 -> OUT 9.0s
    expect($("outT").textContent).toBe("9.0s");
    expect($("lenT").textContent).toBe("7.0s kept");

    // D toggles draw mode (an earlier test may have left it on).
    if ($("draw").getAttribute("aria-pressed") === "true") $("draw").click();
    keyBody("d");
    expect($("draw").getAttribute("aria-pressed")).toBe("true");
    keyBody("d");
    expect($("draw").getAttribute("aria-pressed")).toBe("false");

    // Delete removes the focused box; re-add it so later tests find it.
    const rm = defined($("boxList").querySelector("button") ?? undefined);
    rm.focus();
    keyBody("Delete");
    expect($("boxList").children).toHaveLength(0);
    for (const [id, v] of [["bx", "10"], ["by", "20"], ["bw", "50"], ["bh", "30"]] as const) ($(id) as HTMLInputElement).value = v;
    ($("boxForm") as HTMLFormElement).requestSubmit();
    expect($("boxList").children).toHaveLength(1);

    // Esc cancels a draft box.
    const stage = $("stage");
    $("draw").click();
    stage.dispatchEvent(new dom.window.MouseEvent("pointerdown", { clientX: 5, clientY: 5, bubbles: true }));
    expect(stage.querySelector(".box.draft")).not.toBeNull();
    keyBody("Escape");
    expect(stage.querySelector(".box.draft")).toBeNull();
    $("draw").click();

    // Space/K play and pause.
    keyBody("k");
    expect($("play").textContent).toBe("Pause");
    keyBody(" ");
    expect($("play").textContent).toBe("Play");
  });

  it("shows the shortcut list on ? and ignores keys typed into inputs (#380)", () => {
    const doc = dom.window.document;
    const keyBody = (k: string) =>
      doc.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

    keyBody("?");
    expect($("shortcuts").hidden).toBe(false);
    expect(doc.activeElement).toBe($("shortcutsClose"));
    // While the list is open it keeps the keys: K does not start playback.
    keyBody("k");
    expect($("play").textContent).toBe("Play");
    keyBody("Escape");
    expect($("shortcuts").hidden).toBe(true);
    expect($("hint").textContent).toContain("Press ? for keyboard shortcuts");

    // Inside a number input the same keys keep their typing meaning.
    if ($("draw").getAttribute("aria-pressed") === "true") $("draw").click();
    const bx = $("bx") as HTMLInputElement;
    bx.focus();
    const before = value("seek");
    for (const k of ["l", "i", "o", "?", "d"]) {
      bx.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    }
    expect(value("seek")).toBe(before);
    expect($("shortcuts").hidden).toBe(true);
    expect($("draw").getAttribute("aria-pressed")).toBe("false");
    expect($("play").textContent).toBe("Play");
  });

  it("leaves modifier combos to the browser and Space to a focused button (#380)", () => {
    const doc = dom.window.document;
    if ($("draw").getAttribute("aria-pressed") === "true") $("draw").click();
    const before = value("seek");
    for (const mod of ["ctrlKey", "metaKey", "altKey"] as const) {
      for (const k of ["l", "d", "k", "o"]) {
        const ev = new dom.window.KeyboardEvent("keydown", { key: k, [mod]: true, bubbles: true, cancelable: true });
        doc.body.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
      }
    }
    expect(value("seek")).toBe(before);
    expect($("draw").getAttribute("aria-pressed")).toBe("false");
    expect($("play").textContent).toBe("Play");
    // Space on a focused button is left for the button itself.
    $("draw").focus();
    const space = new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    $("draw").dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    expect($("play").textContent).toBe("Play");
  });

  describe("cut selection (#375)", () => {
    afterAll(() => {
      // Undo every cut and restore the 2-9 s trim the export test expects.
      while ($("cutList").querySelector("button")) ($("cutList").querySelector("button") as HTMLButtonElement).click();
      key("hIn", "Home");
      key("hIn", "ArrowRight");
      key("hIn", "ArrowRight");
      key("hOut", "End");
      key("hOut", "ArrowLeft");
    });
    it("refuses to cut without a selection, then cuts IN-OUT and resets the selection", () => {
      key("hIn", "Home");
      key("hOut", "End");
      key("play", "x");
      expect($("status").textContent).toMatch(/Set IN and OUT/);
      expect($("cutList").children).toHaveLength(0);
      key("hIn", "ArrowRight"); // IN 1 s
      key("hOut", "Home"); // OUT = end of frame 1 = 2 s
      key("play", "X");
      expect($("cutList").textContent).toContain("cut 1.0-2.0s");
      expect($("cutShades").children).toHaveLength(1);
      expect($("inT").textContent).toBe("0.0s");
      expect($("lenT").textContent).toBe("9.0s kept");
      expect(($("apply") as HTMLButtonElement).disabled).toBe(false);
    });
    it("merges overlapping cuts and undoes one from the list with Delete", () => {
      key("hIn", "ArrowRight");
      key("hIn", "ArrowRight"); // IN 2 s, touching the first cut
      key("hOut", "Home");
      key("hOut", "ArrowRight"); // OUT 4 s
      $("cut").click();
      expect($("cutList").children).toHaveLength(1);
      expect($("cutList").textContent).toContain("cut 1.0-4.0s");
      ($("cutList").querySelector("button") as HTMLButtonElement).focus();
      key("cutList", "Delete");
      expect($("cutList").children).toHaveLength(0);
      expect($("cutShades").children).toHaveLength(0);
    });
    it("exports cuts after the redaction and before the trim", async () => {
      key("hIn", "Home");
      key("hIn", "ArrowRight"); // IN 1
      key("hOut", "Home"); // OUT 2
      $("cut").click();
      key("hIn", "ArrowRight");
      key("hIn", "ArrowRight");
      key("hOut", "End");
      key("hOut", "ArrowLeft"); // trim 2-9
      $("apply").click();
      await vi.waitFor(() => expect($("status").textContent).toBe("Saved C:/out/clip-reviewed.mp4"));
      expect((calls.at(-1)!.arguments.steps as Array<{ op: string }>).map((s) => s.op)).toEqual(["redact", "cut", "trim"]);
      expect((calls.at(-1)!.arguments.steps as Array<Record<string, unknown>>)[1]).toEqual({ op: "cut", ranges: [{ start: 1, end: 2 }] });
    });
  });

  it("exports the boxes and the trim as one pipeline call", async () => {
    $("apply").click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Saved C:/out/clip-reviewed.mp4"));
    expect(calls.at(-1)).toEqual({
      name: "pipeline",
      arguments: {
        input: "C:/rec/clip.mp4",
        steps: [
          { op: "redact", regions: [{ x: 10, y: 20, width: 50, height: 30 }] },
          { op: "trim", start: 2, end: 9 },
        ],
      },
    });
  });

  describe("a box limited to a time window (#377)", () => {
    const setField = (id: string, v: string) => (($(id) as HTMLInputElement).value = v);
    const addBox = (x: string, y: string, w: string, h: string) => {
      for (const [id, v] of [["bx", x], ["by", y], ["bw", w], ["bh", h]] as const) setField(id, v);
      ($("boxForm") as HTMLFormElement).requestSubmit();
    };
    /** Moves the playhead to frame index i (times: 0 1 2 3 4 4.5 5 6 7 8 9). */
    const seekToFrame = (i: number) => {
      key("seek", "Home");
      for (let n = 0; n < i; n++) key("seek", "ArrowRight");
    };
    const stageBoxes = () => [...$("stage").querySelectorAll(".box:not(.draft)")].map((b) => b.textContent);
    const boxCount = () => $("boxList").children.length;

    it("fills the window fields from the playhead", () => {
      seekToFrame(4);
      $("bsNow").click();
      seekToFrame(9); // frame 9 shows 8-9 s: TO takes its end (#386)
      $("beNow").click();
      expect([($("bs") as HTMLInputElement).value, ($("be") as HTMLInputElement).value]).toEqual(["4", "9"]);
    });

    it("both Playhead buttons on one frame give a window covering that frame (#386)", () => {
      seekToFrame(5); // frame 5 shows 4.5-5 s
      $("bsNow").click();
      $("beNow").click();
      expect([($("bs") as HTMLInputElement).value, ($("be") as HTMLInputElement).value]).toEqual(["4.5", "5"]);
      seekToFrame(4); // back to the 4-9 s window the next tests use
      $("bsNow").click();
      seekToFrame(9);
      $("beNow").click();
    });

    it("adds a windowed box, shows its window in the list, and refuses a window that ends before it starts", () => {
      const before = boxCount();
      addBox("20", "20", "40", "40");
      expect(boxCount()).toBe(before + 1);
      expect($("boxList").lastElementChild?.firstChild?.textContent).toBe(`#2 40${String.fromCharCode(0xd7)}40 at 20,20 00:04.0${String.fromCharCode(0x2013)}00:09.0`);
      setField("bs", "6");
      setField("be", "5");
      addBox("20", "20", "40", "40");
      expect($("status").className).toBe("err");
      expect($("status").textContent).toMatch(/end after it starts/);
      setField("be", "99");
      addBox("20", "20", "40", "40");
      expect($("status").textContent).toMatch(/within 0-10\.0s/);
      expect(boxCount()).toBe(before + 1);
    });

    it("draws a box on the stage only while the playhead is inside its window", () => {
      seekToFrame(2); // 2 s: before the window
      expect(stageBoxes()).toEqual(["1"]);
      seekToFrame(4); // 4 s: the window opens (inclusive)
      expect(stageBoxes()).toEqual(["1", "2"]);
      seekToFrame(8); // 7 s: inside
      expect(stageBoxes()).toEqual(["1", "2"]);
      seekToFrame(10); // 9 s: the window closes (inclusive)
      expect(stageBoxes()).toEqual(["1", "2"]);
    });

    it("exports start and end only on the box that has them", async () => {
      const before = calls.length;
      $("apply").click();
      await vi.waitFor(() => expect(calls).toHaveLength(before + 1));
      expect(calls.at(-1)?.arguments).toMatchObject({
        steps: [
          { op: "redact", regions: [
            { x: 10, y: 20, width: 50, height: 30 },
            { x: 20, y: 20, width: 40, height: 40, start: 4, end: 9 },
          ] },
          { op: "trim", start: 2, end: 9 },
        ],
      });
      const regions = (calls.at(-1)?.arguments.steps as Array<{ regions?: object[] }>)[0]?.regions;
      expect(regions?.[0]).not.toHaveProperty("start");
      expect(regions?.[0]).not.toHaveProperty("end");
    });

    it("accepts a half-open window: only a start runs to the end of the video", () => {
      setField("bs", "7");
      setField("be", "");
      addBox("0", "0", "10", "10");
      expect($("boxList").lastElementChild?.firstChild?.textContent).toMatch(/00:07\.0–end$/);
      seekToFrame(4); // 4 s: before the new box's start
      expect(stageBoxes()).toEqual(["1", "2"]);
      seekToFrame(9); // 8 s
      expect(stageBoxes()).toEqual(["1", "2", "3"]);
    });
  });

  describe("notes for the agent at the playhead (#376)", () => {
    const doc = () => dom.window.document;
    const keyBody = (k: string) =>
      doc().body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    const noteText = () => $("noteText") as HTMLInputElement;
    const submit = () => ($("noteForm") as HTMLFormElement).requestSubmit();
    const markerCalls = () => calls.filter((c) => c.name === "add_marker");

    it("N opens a labelled one-line field at the playhead, and Esc closes it without saving", () => {
      expect(($("note") as HTMLButtonElement).disabled).toBe(false);
      expect($("noteForm").hidden).toBe(true);
      key("seek", "Home");
      for (let n = 0; n < 5; n++) key("seek", "ArrowRight"); // 4.5 s, the scene-change frame
      const n = new dom.window.KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true });
      doc().body.dispatchEvent(n);
      expect(n.defaultPrevented).toBe(true); // or the N would land in the field
      expect($("noteForm").hidden).toBe(false);
      expect(doc().activeElement).toBe(noteText());
      expect($("noteAt").textContent).toBe("NOTE at 00:04.5");
      expect(($("noteAt") as HTMLLabelElement).htmlFor).toBe("noteText");
      // Typing keeps its keys: N, K and X inside the field are text, not shortcuts.
      for (const k of ["n", "k", "x"]) noteText().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
      expect($("play").textContent).toBe("Play");
      noteText().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect($("noteForm").hidden).toBe(true);
      expect(doc().activeElement).toBe($("note"));
      expect(markerCalls()).toHaveLength(0);
    });

    it("refuses an empty note, and reports a failed save without losing the text", async () => {
      $("note").click();
      noteText().value = "   ";
      submit();
      expect($("status").className).toBe("err");
      expect($("status").textContent).toMatch(/needs some text/);
      expect(markerCalls()).toHaveLength(0);
      noteText().value = "fail me";
      submit();
      await vi.waitFor(() => expect($("status").textContent).toBe("Could not save the note: Output not allowed."));
      expect($("noteForm").hidden).toBe(false);
      expect(noteText().value).toBe("fail me");
      expect($("marks").querySelectorAll("b.note")).toHaveLength(0);
      $("noteCancel").click();
    });

    it("saves the note as a marker through add_marker, and shows it on the timeline and in the list", async () => {
      const before = contexts.length;
      $("note").click();
      noteText().value = "  The Save button  does nothing here ";
      keyBody("l"); // the playhead may move while the field is open: the note stays at 4.5 s
      submit();
      await vi.waitFor(() => expect($("status").textContent).toMatch(/^Note saved at 00:04\.5/));
      expect(markerCalls().at(-1)).toEqual({
        name: "add_marker",
        arguments: { input: "C:/rec/clip.mp4", at: 4.5, label: "The Save button does nothing here" },
      });
      expect($("status").getAttribute("role")).toBe("status"); // announced to a screen reader
      expect($("noteForm").hidden).toBe(true);
      expect(doc().activeElement).toBe($("note"));
      const ticks = $("marks").querySelectorAll<HTMLElement>("b.note");
      expect(ticks).toHaveLength(1);
      expect(defined(ticks[0]).style.left).toBe("45%");
      expect($("markList").hidden).toBe(false);
      const entry = defined($("markList").querySelector<HTMLButtonElement>("li.note button") ?? undefined);
      expect(entry.textContent).toBe("00:04.5The Save button does nothing here");
      expect(entry.getAttribute("aria-label")).toBe("Go to note The Save button does nothing here at 00:04.5");
      key("seek", "End");
      entry.click();
      expect(value("seek")).toBe("00:04.5 of 00:10.0");
      await vi.waitFor(() => expect(contexts.length).toBe(before + 1));
    });

    it("tells the agent each note with its timecode and the frame the person saw", async () => {
      const before = contexts.length;
      key("seek", "End"); // 9 s
      $("note").click();
      noteText().value = "Cut everything after this";
      submit();
      await vi.waitFor(() => expect(contexts.length).toBe(before + 1));
      const ctx = defined(contexts.at(-1));
      const text = defined(ctx.content[0]?.text);
      expect(text).toContain("the user left 2 note(s), saved as markers");
      expect(text).toContain("1. [00:04.5] (4.5s in clip.mp4) The Save button does nothing here");
      expect(text).toContain("2. [00:09.0] (9s in clip.mp4) Cut everything after this");
      // One frame per note, as image content: the host hands it to the model.
      expect(ctx.content.slice(1)).toEqual([
        { type: "image", mimeType: "image/jpeg", data: "AA==" },
        { type: "image", mimeType: "image/jpeg", data: "AA==" },
      ]);
      expect(ctx.structuredContent.notes).toEqual([
        { input: "C:/rec/clip.mp4", t: 4.5, timecode: "00:04.5", note: "The Save button does nothing here" },
        { input: "C:/rec/clip.mp4", t: 9, timecode: "00:09.0", note: "Cut everything after this" },
      ]);
      // Earlier exports in this session are still in the update: the host keeps only the latest one.
      expect(text).toContain("the user exported C:/rec/clip.mp4");
      expect(ctx.structuredContent).toMatchObject({ input: "C:/rec/clip.mp4", output: "C:/out/clip-reviewed.mp4" });
    });

    it("keeps the context bounded: frames for the last 8 notes only", async () => {
      for (let n = 0; n < 8; n++) {
        const before = contexts.length;
        $("note").click();
        noteText().value = `note ${n}`;
        submit();
        await vi.waitFor(() => expect(contexts.length).toBe(before + 1));
      }
      const ctx = defined(contexts.at(-1));
      expect(ctx.structuredContent.notes).toHaveLength(10);
      expect(ctx.content.filter((c) => c.type === "image")).toHaveLength(8);
      expect(ctx.content[0]?.text).toContain("The frames at the last 8 notes follow");
    });
  });

  describe("scan for secrets (#374)", () => {
    // One text per alternative of the shared secret pattern, and the kind the player should name it.
    const SAMPLES: Array<[text: string, kind: string]> = [
      ["sk-abcdefgh1234", "API key"],
      ["ghp_abcdefghij1234", "GitHub token"],
      ["ghp-abcdefghij1234", "GitHub token"], // OCR read the _ as -
      ["github_pat_abcdefghij12", "GitHub token"],
      ["xoxb-12345678-abcd", "Slack token"],
      ["AKIAABCDEFGHIJKLMNOP", "AWS access key"],
      ["AIzaSyA-abcdefghijklmnopqrstuv", "Google API key"],
      ["eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0", "JWT"],
      ["password: hunter2", "password"],
      ["api key = 12345", "API key"],
      ["Bearer abc.def", "token"],
      ["token=ghp_abcdefghij1234", "GitHub token"], // the token's shape wins over the label
      ["secret=xyzzy", "secret"],
    ];
    const hit = (text: string, y: number, start = 0, end = 2) => ({
      match: { t: start, text, line: `export KEY ${text}`, x: 14, y: y + 4, width: 92, height: 12 },
      region: { x: 10, y, width: 100, height: 20, start, end },
    });
    const answer = (hits: Array<ReturnType<typeof hit>>, framesScanned = 10) => ({
      input: "C:/rec/clip.mp4", imageSize: { width: 320, height: 180 }, scan: { everySec: 1, framesScanned },
      matchCount: hits.length, matches: hits.map((h) => h.match), redactRegions: hits.map((h) => h.region),
    });
    const scan = async (result: Record<string, unknown> | null, done: RegExp) => {
      scanResult = result;
      $("scan").click();
      await vi.waitFor(() => expect($("status").textContent).toMatch(done));
    };
    const labels = () => [...$("boxList").children].map((li) => li.firstChild!.textContent ?? "");
    const suggested = () => labels().filter((l) => l.includes("suggested"));
    let drawn = 0;

    it("ships a query find_text accepts and a kind for every shape the pattern finds", () => {
      const { query, kinds } = playerSecretScan();
      expect(query).toBe(DEFAULT_SECRET_PATTERN);
      expect(query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
      expect(kinds).toBe(SECRET_KINDS);
      for (const k of kinds) expect(() => new RegExp(k.pattern, "i")).not.toThrow();
      for (const [text] of SAMPLES) {
        const variants = [text, text.replace(/-/g, "_"), text.replace(/_/g, "-")];
        expect(variants.some((v) => new RegExp(DEFAULT_SECRET_PATTERN, "i").test(v)), text).toBe(true);
      }
    });

    it("one click asks find_text for redaction boxes and adds a box per hit, named by kind and never by text", async () => {
      drawn = labels().length;
      const scanBtn = $("scan") as HTMLButtonElement;
      expect(scanBtn.tagName).toBe("BUTTON"); // focusable, and Enter or Space presses it
      expect(scanBtn.disabled).toBe(false);
      await scan(answer(SAMPLES.map(([text], i) => hit(text, i * 12))), /suggested box/);
      expect(calls.at(-1)).toEqual({
        name: "find_text",
        arguments: { input: "C:/rec/clip.mp4", scanEverySec: 1, maxFrames: 60, query: DEFAULT_SECRET_PATTERN, regex: true, redact: true, returnImage: false },
      });
      expect($("status").textContent).toMatch(/^13 suggested boxes in 10 frames\./);
      expect($("status").getAttribute("role")).toBe("status");
      expect(scanBtn.disabled).toBe(false);
      expect(scanBtn.hasAttribute("aria-busy")).toBe(false);
      expect(labels()).toHaveLength(drawn + SAMPLES.length);
      SAMPLES.forEach(([, kind], i) => {
        const n = drawn + i + 1;
        expect(suggested()[i]).toBe(`#${n} suggested: ${kind}, 100${String.fromCharCode(0xd7)}20 at 10,${i * 12} 00:00.0${String.fromCharCode(0x2013)}00:02.0`);
      });
      expect($("boxList").querySelectorAll("li.suggested button")[0]?.getAttribute("aria-label")).toBe(`Remove suggested box ${drawn + 1} (API key)`);
      // No matched text, or the line it was on, reaches the page.
      const page = dom.window.document.body.innerHTML + [...dom.window.document.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")).join(" ");
      for (const leak of ["hunter2", "abcdefghij", "xyzzy", "12345", "export KEY", "eyJ", "AKIA", "AIza"]) expect(page, leak).not.toContain(leak);
      // On the stage, at a frame inside the windows, the tag carries the number and the kind.
      key("seek", "Home");
      const tags = [...$("stage").querySelectorAll(".box.suggested span")].map((s) => s.textContent);
      expect(tags).toHaveLength(SAMPLES.length);
      expect(tags[1]).toBe(`${drawn + 2} GitHub token`);
    });

    it("merges one secret seen on several sampled frames into one box, and a new scan replaces the last one's boxes", async () => {
      const [gh, pw] = [defined(SAMPLES[1])[0], defined(SAMPLES[8])[0]];
      await scan(answer([hit(gh, 40, 0, 2), hit(pw, 90, 0, 2), hit(gh, 42, 1, 3), hit(gh, 40, 2, 4), hit(gh, 40, 7, 9)], 8), /suggested box/);
      expect($("status").textContent).toMatch(/^3 suggested boxes in 8 frames\./);
      expect(labels()).toHaveLength(drawn + 3); // the drawn boxes stay
      expect(suggested().map((l) => l.replace(/^#\d+ /, ""))).toEqual([
        `suggested: GitHub token, 100${String.fromCharCode(0xd7)}22 at 10,40 00:00.0${String.fromCharCode(0x2013)}00:04.0`,
        `suggested: password, 100${String.fromCharCode(0xd7)}20 at 10,90 00:00.0${String.fromCharCode(0x2013)}00:02.0`,
        `suggested: GitHub token, 100${String.fromCharCode(0xd7)}20 at 10,40 00:07.0${String.fromCharCode(0x2013)}00:09.0`,
      ]);
    });

    it("removes a suggested box from the keyboard, like a drawn one", () => {
      const rm = defined($("boxList").querySelectorAll<HTMLButtonElement>("li.suggested button")[1]);
      rm.focus();
      rm.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
      expect(suggested()).toHaveLength(2);
      expect(suggested().some((l) => l.includes("password"))).toBe(false);
      expect(dom.window.document.activeElement?.closest("#boxList")).not.toBeNull();
    });

    it("exports suggested boxes as ordinary regions with their windows", async () => {
      const before = calls.length;
      $("apply").click();
      await vi.waitFor(() => expect(calls).toHaveLength(before + 1));
      const regions = defined((calls.at(-1)?.arguments.steps as Array<{ op: string; regions?: object[] }>)[0]?.regions);
      expect(regions).toHaveLength(drawn + 2);
      expect(regions.slice(-2)).toEqual([
        { x: 10, y: 40, width: 100, height: 22, start: 0, end: 4 },
        { x: 10, y: 40, width: 100, height: 20, start: 7, end: 9 },
      ]);
      await vi.waitFor(() => expect($("status").textContent).toBe("Saved C:/out/clip-reviewed.mp4"));
    });

    it("says so when nothing is found or the scan fails, and leaves the drawn boxes alone", async () => {
      await scan(answer([], 10), /No secrets found/);
      expect($("status").textContent).toMatch(/^No secrets found in 10 frames\./);
      expect(labels()).toHaveLength(drawn);
      await scan(null, /scan failed/);
      expect($("status").textContent).toBe("The secret scan failed: OCR is not available.");
      expect($("status").className).toBe("err");
      expect(($("scan") as HTMLButtonElement).disabled).toBe(false);
      expect(labels()).toHaveLength(drawn);
    });
  });

  describe("clicks and captions on the timeline (#378)", () => {
    const doc = () => dom.window.document;
    const ticks = () => [...$("clickRow").querySelectorAll<HTMLButtonElement>("button")];
    const lines = () => [...$("capList").querySelectorAll<HTMLButtonElement>("button")];
    const seekToFrame = (i: number) => {
      key("seek", "Home");
      for (let n = 0; n < i; n++) key("seek", "ArrowRight");
    };
    const press = (el: HTMLElement, k: string) => el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

    it("a recording without an event log or transcript shows neither track", () => {
      for (const id of ["clickRow", "caption", "capList", "tracks", "cross"]) expect($(id).hidden, id).toBe(true);
      expect(ticks()).toHaveLength(0);
      expect(lines()).toHaveLength(0);
      seekToFrame(1);
      expect(($("frame") as HTMLImageElement).alt).toBe("Frame at 00:01.0");
    });

    it("draws a tick per click under the timeline, named for a screen reader, with one tab stop", async () => {
      $("openResult").click(); // the exported copy has both sidecars
      await vi.waitFor(() => expect($("clickRow").hidden).toBe(false));
      expect($("file").textContent).toBe("clip-reviewed.mp4");
      expect($("clickRow").getAttribute("role")).toBe("group");
      expect(ticks().map((b) => b.style.left)).toEqual(["12%", "46%", "80%"]);
      expect(ticks().map((b) => b.getAttribute("aria-label"))).toEqual([
        "left click at 00:01.2 on Save",
        "right click at 00:04.6",
        "left click at 00:08.0",
      ]);
      expect(ticks().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
      expect($("tracks").hidden).toBe(false);
      expect($("trackNote").textContent).toBe("3 of 10000 clicks shown");
    });

    it("moves between ticks with the arrow keys, and a tick seeks when activated", () => {
      const [a, b, c] = ticks() as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
      a.focus();
      press(a, "ArrowRight");
      expect(doc().activeElement).toBe(b);
      expect(ticks().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
      press(b, "End");
      expect(doc().activeElement).toBe(c);
      press(c, "ArrowRight"); // stays on the last one
      expect(doc().activeElement).toBe(c);
      press(c, "Home");
      expect(doc().activeElement).toBe(a);
      press(a, "ArrowRight");
      const before = value("seek");
      b.click(); // Enter or Space on the focused button
      expect(value("seek")).toBe("00:04.5 of 00:10.0"); // the frame showing 4.6 s
      expect(value("seek")).not.toBe(before);
    });

    it("shows a crosshair at the click point while a tick is focused or hovered", () => {
      const [a, , c] = ticks() as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
      a.focus();
      expect($("cross").hidden).toBe(false);
      expect($("cross").style.left).toMatch(/px$/);
      a.blur();
      expect($("cross").hidden).toBe(true);
      a.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
      expect($("cross").hidden).toBe(false);
      a.dispatchEvent(new dom.window.MouseEvent("mouseleave"));
      expect($("cross").hidden).toBe(true);
      c.focus(); // a click outside the recorded area has no point to mark
      expect($("cross").hidden).toBe(true);
      c.blur();
    });

    it("shows the caption for the current frame, in the frame's alt text too", () => {
      const caption = () => $("caption").textContent;
      const alt = () => ($("frame") as HTMLImageElement).alt;
      expect($("caption").hidden).toBe(false);
      seekToFrame(0); // 0-1 s: the first line starts inside it
      expect(caption()).toBe("First we open the settings.");
      seekToFrame(2); // 2 s: still on screen (until 2.4 s)
      expect(caption()).toBe("First we open the settings.");
      expect(alt()).toBe("Frame at 00:02.0. Caption: First we open the settings.");
      seekToFrame(3); // 3-4 s: silence
      expect(caption()).toBe("");
      expect(alt()).toBe("Frame at 00:03.0");
      seekToFrame(4); // 4-4.5 s: a line shorter than the frame, inside it
      expect(caption()).toBe("Short one.");
      seekToFrame(7); // 6 s
      expect(caption()).toBe("Then press Save.");
      expect(lines().map((b) => b.getAttribute("aria-current"))).toEqual([null, null, "true"]);
    });

    it("lists the caption lines: each seeks when activated, with one tab stop and arrow keys", () => {
      expect($("capList").hidden).toBe(false);
      expect(lines().map((b) => b.textContent)).toEqual(["00:00.5First we open the settings.", "00:04.2Short one.", "00:06.0Then press Save."]);
      expect(lines()[1]?.getAttribute("aria-label")).toBe("Go to caption at 00:04.2: Short one.");
      expect(lines().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
      const [first, second] = lines() as [HTMLButtonElement, HTMLButtonElement];
      first.focus();
      press(first, "ArrowDown");
      expect(doc().activeElement).toBe(second);
      second.click();
      expect(value("seek")).toBe("00:04.0 of 00:10.0"); // the frame showing 4.2 s
      expect($("caption").textContent).toBe("Short one.");
      expect(lines().map((b) => b.getAttribute("aria-current"))).toEqual([null, "true", null]);
    });

    it("toggles each track off and on", () => {
      $("tClicks").click();
      expect($("tClicks").getAttribute("aria-pressed")).toBe("false");
      expect($("clickRow").hidden).toBe(true);
      expect($("status").textContent).toBe("Clicks hidden.");
      expect($("caption").hidden).toBe(false); // the other track is untouched
      $("tCaptions").click();
      expect($("tCaptions").getAttribute("aria-pressed")).toBe("false");
      expect($("caption").hidden).toBe(true);
      expect($("capList").hidden).toBe(true);
      expect(($("frame") as HTMLImageElement).alt).toBe("Frame at 00:04.0");
      $("tClicks").click();
      $("tCaptions").click();
      for (const id of ["clickRow", "caption", "capList"]) expect($(id).hidden, id).toBe(false);
      expect(($("frame") as HTMLImageElement).alt).toBe("Frame at 00:04.0. Caption: Short one.");
    });
  });
});
