/**
 * Every non-capture tool through the MCP tool layer on tiny lavfi fixtures
 * (#261): each case calls the tool over an in-memory Client, checks the
 * result is not an error, validates structuredContent against the tool's
 * published outputSchema, and ffprobes every media file the result names.
 *
 * A guard test fails when a registered tool has neither a case here nor an
 * entry in SKIPPED with the reason it cannot run on a fixture (a live desktop
 * capture, typically) and where it is covered instead.
 *
 * Skipped without ffmpeg; REQUIRE_FFMPEG=1 (CI) makes that a failure through
 * the availability check in ffmpeg.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks } from "../../utils/ffmpeg.js";
import { formatEventsJsonl, type InputEvent } from "../../utils/events.js";
import { writeMarkers } from "../../utils/chapters.js";
import { ocrStatus } from "../../utils/capabilities.js";
import { ttsStatus } from "../../utils/narrate.js";
import { MCP_APPS_EXTENSION, MCP_APP_MIME } from "../../utils/player.js";
import { clockSkips } from "../../utils/compose.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const AVAILABLE = binaryWorks(FFMPEG) && binaryWorks(FFPROBE);
const WIN = process.platform === "win32";
const OCR = AVAILABLE && WIN && (await ocrStatus()).available;
const TTS = AVAILABLE && WIN && (await ttsStatus()).available;
const WHISPER = !!process.env.SCREENCAST_WHISPER_MODEL;
// Trace edit jobs on stderr: the clip case hangs now and then on Windows CI,
// and the trace shows whether ffmpeg was working, done, or silent (#281).
process.env.SCREENCAST_DEBUG_JOBS = "1";

/** Tools with no case here, why, and where they are covered instead. */
const SKIPPED: Record<string, string> = {
  start_recording: "live desktop capture: captureSmoke.test.ts (RUN_CAPTURE_SMOKE), argument errors in server.test.ts",
  stop_recording: "needs a live capture: captureSmoke.test.ts; a stopped record in server.test.ts",
  pause_recording: "needs a live capture: captureSmoke.test.ts",
  resume_recording: "needs a live capture: captureSmoke.test.ts",
  screenshot: "live desktop capture: captureSmoke.test.ts, target errors in server.test.ts",
  wait_for_change: "polls a live screen target: target errors in server.test.ts",
  list_targets: "enumerates live desktop windows: server.test.ts and targetList.test.ts with a faked desktop",
};

/** The tools #261 found were never called in a behavior test. */
const ISSUE_261 = [
  "save_replay", "list_sessions", "convert", "overlay", "compress", "extract_audio", "normalize_audio",
  "denoise", "list_audio_devices", "list_video_devices", "xfade_transition", "assemble_highlights",
  "title_card", "music_bed",
];

interface Fx {
  dir: string;
  av: string;
  av2: string;
  v: string;
  png: string;
  png2: string;
  wav: string;
  srt: string;
}

interface Case {
  name: string;
  args: (fx: Fx) => Record<string, unknown>;
  /** "media": the result must name at least one media file ffprobe can read.
   * "ok": a clean, schema-valid result. "error": a clean isError result. */
  expect: "media" | "ok" | "error";
  /** Why an "error" case cannot succeed on a fixture. */
  why?: string;
  /** Run only when this holds (a Windows engine, a whisper model). */
  when?: boolean;
  /** Off Windows, accept a clean isError (a Windows-only device API). */
  winOnly?: boolean;
}

/** Per-call request timeout, inside the describe's 300 s budget (#281). */
const CALL_OPTS = { timeout: 240_000, resetTimeoutOnProgress: true };

const SRT = "1\n00:00:00,200 --> 00:00:01,200\nHello there\n\n2\n00:00:01,500 --> 00:00:02,500\nSecond line\n";

const CASES: Case[] = [
  { name: "get_media_info", args: (f) => ({ input: f.av }), expect: "ok" },
  {
    name: "delete_recording",
    args: (f) => {
      const doomed = join(f.dir, "doomed.mp4");
      copyFileSync(f.av, doomed);
      writeFileSync(`${doomed}.index.json`, "{}");
      return { input: doomed };
    },
    expect: "ok",
  },
  { name: "trim", args: (f) => ({ input: f.av, start: 0.5, end: 2 }), expect: "media" },
  { name: "concat", args: (f) => ({ inputs: [f.av, f.av2] }), expect: "media" },
  { name: "convert", args: (f) => ({ input: f.v, format: "gif", fps: 8, width: 160 }), expect: "media" },
  { name: "export_gif", args: (f) => ({ input: f.v, fps: 8, width: 160 }), expect: "media" },
  { name: "crop", args: (f) => ({ input: f.v, x: 0, y: 0, width: 160, height: 120 }), expect: "media" },
  { name: "scale", args: (f) => ({ input: f.v, width: 160 }), expect: "media" },
  { name: "speed", args: (f) => ({ input: f.av, factor: 2 }), expect: "media" },
  { name: "overlay", args: (f) => ({ input: f.av, overlay: f.png, x: 10, y: 10, width: 32 }), expect: "media" },
  { name: "perf_overlay", args: (f) => ({ input: f.av }), expect: "media" },
  { name: "compose", args: (f) => ({ inputs: [{ path: f.av, label: "Before" }, { path: f.av2 }], layout: "stack" }), expect: "media" },
  { name: "callout", args: (f) => ({ input: f.v, items: [{ type: "box", x: 20, y: 20, width: 80, height: 60 }] }), expect: "media" },
  { name: "keystroke_overlay", args: (f) => ({ input: f.av }), expect: "media" },
  { name: "cursor", args: (f) => ({ input: f.av }), expect: "media" },
  { name: "backdrop", args: (f) => ({ input: f.v, padding: 20 }), expect: "media" },
  { name: "compress", args: (f) => ({ input: f.av, level: "heavy" }), expect: "media" },
  { name: "extract_audio", args: (f) => ({ input: f.av, format: "wav" }), expect: "media" },
  { name: "normalize_audio", args: (f) => ({ input: f.av }), expect: "media" },
  { name: "denoise", args: (f) => ({ input: f.av }), expect: "media" },
  { name: "burn_subtitles", args: (f) => ({ input: f.v, subtitles: f.srt }), expect: "media" },
  { name: "translate_subtitles", args: (f) => ({ input: f.srt }), expect: "ok" },
  { name: "chapters", args: (f) => ({ input: f.av, chapters: [{ start: 0, title: "Intro" }, { start: 1.5, title: "Second" }] }), expect: "media" },
  { name: "clip", args: (f) => ({ input: f.av, segments: [{ start: 0, end: 1 }, { start: 1.5, end: 2.5 }] }), expect: "media" },
  { name: "cut_idle", args: (f) => ({ input: f.av, dryRun: true }), expect: "ok" },
  { name: "cut_by_transcript", args: (f) => ({ input: f.av, srt: f.srt, remove: [1] }), expect: "media" },
  { name: "redact_region", args: (f) => ({ input: f.v, regions: [{ x: 0, y: 0, width: 64, height: 48 }] }), expect: "media" },
  { name: "xfade_transition", args: (f) => ({ inputA: f.av, inputB: f.av2, duration: 0.5 }), expect: "media" },
  { name: "assemble_highlights", args: (f) => ({ clips: [f.av, f.av2], width: 320, height: 240, fps: 15 }), expect: "media" },
  { name: "title_card", args: (f) => ({ text: "Release notes", duration: 1, width: 320, height: 240, fps: 15, output: join(f.dir, "title.mp4") }), expect: "media" },
  { name: "music_bed", args: (f) => ({ video: f.av, music: f.wav }), expect: "media" },
  { name: "reframe", args: (f) => ({ input: f.v, aspect: "1:1" }), expect: "media" },
  {
    name: "zoom",
    args: (f) => ({ input: f.v, keyframes: [{ t: 0.5, x: 0, y: 0, width: 160, height: 120 }, { t: 1.5, full: true }] }),
    expect: "media",
  },
  { name: "pipeline", args: (f) => ({ input: f.av, steps: [{ op: "trim", start: 0, end: 2 }, { op: "scale", width: 160 }], quality: "draft" }), expect: "media" },
  { name: "timeline", args: (f) => ({ clips: [{ file: f.av, out: 1 }, { file: f.av, in: 1, out: 2, transition: { type: "fade", duration: 0.25 } }], quality: "draft" }), expect: "media" },
  { name: "export_preset", args: (f) => ({ input: f.v, platform: "square" }), expect: "media" },
  { name: "sample_frames", args: (f) => ({ input: f.av, timestamps: [0.5, 1.5], returnImages: false }), expect: "media" },
  { name: "contact_sheet", args: (f) => ({ input: f.av, count: 4, returnImage: false }), expect: "media" },
  { name: "screen_diff", args: (f) => ({ a: f.png, b: f.png2, returnImage: false }), expect: "ok" },
  { name: "review_recording", args: (f) => ({ input: f.av }), expect: "ok" },
  { name: "player_frames", args: (f) => ({ input: f.av, maxFrames: 4 }), expect: "ok" },
  { name: "read_events", args: (f) => ({ input: f.av }), expect: "ok" },
  { name: "add_marker", args: (f) => ({ input: f.av, label: "Second step", at: 1.5 }), expect: "ok" },
  { name: "index_recording", args: (f) => ({ input: f.av, maxFrames: 4 }), expect: "ok" },
  { name: "search_recording", args: (f) => ({ input: f.av, query: "Second step" }), expect: "ok" },
  { name: "bug_report", args: (f) => ({ input: f.av, clipSec: 2, redact: false, gif: false }), expect: "media" },
  { name: "step_guide", args: (f) => ({ input: f.av, ocr: false, format: "md" }), expect: "ok" },
  { name: "find_text", args: (f) => ({ input: f.png, returnImage: false }), expect: "ok", when: OCR },
  { name: "transcribe", args: (f) => ({ input: f.av }), expect: "ok", when: WHISPER },
  { name: "narrate", args: (f) => ({ video: f.av, lines: [{ t: 0.2, text: "Hello" }] }), expect: "media", when: TTS },
  { name: "list_sessions", args: () => ({}), expect: "ok" },
  { name: "get_session", args: () => ({ sessionId: "rec-table" }), expect: "ok" },
  {
    name: "save_replay",
    args: () => ({ sessionId: "rec-table" }),
    expect: "error",
    why: "a replay needs a live capture with replayBufferSec (captureSmoke/replay tests); a stopped session must be refused cleanly",
  },
  { name: "list_audio_devices", args: () => ({}), expect: "ok", winOnly: true },
  { name: "list_video_devices", args: () => ({}), expect: "ok", winOnly: true },
  { name: "doctor", args: () => ({}), expect: "ok" },
];

/** Output extensions ffprobe should be able to open. */
const MEDIA_EXT = new Set([".mp4", ".mkv", ".mov", ".webm", ".gif", ".webp", ".png", ".jpg", ".jpeg", ".mp3", ".wav", ".m4a", ".aac", ".opus"]);

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** The JSON Schema subset zod emits for the output schemas: type, required,
 * properties, items, enum, anyOf/oneOf. Returns the violations. */
function violations(schema: JsonSchema, value: unknown, path = "$"): string[] {
  const alts = schema.anyOf ?? schema.oneOf;
  if (alts) {
    const each = alts.map((s) => violations(s, value, path));
    return each.some((v) => v.length === 0) ? [] : [`${path}: matches no alternative (${each.flat().slice(0, 3).join("; ")})`];
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) return [`${path}: ${JSON.stringify(value)} not in enum`];
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    if (!types.includes(t) && !(t === "integer" && types.includes("number"))) return [`${path}: expected ${types.join("|")}, got ${t}`];
  }
  const out: string[] = [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) out.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in obj && obj[key] !== undefined) out.push(...violations(sub, obj[key], `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => out.push(...violations(schema.items!, v, `${path}[${i}]`)));
  return out;
}

/** Existing media files named anywhere in a result. */
function mediaPaths(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    if (isAbsolute(value) && MEDIA_EXT.has(extname(value).toLowerCase()) && existsSync(value) && statSync(value).isFile()) found.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) mediaPaths(v, found);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) mediaPaths(v, found);
  }
  return found;
}

/** ffprobe's streams of a file: at least one, with sane dimensions. */
function probeStreams(path: string): Array<{ codec_type: string; width?: number; height?: number }> {
  const res = spawnSync(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", path], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`ffprobe failed on ${path}: ${res.stderr}`);
  return (JSON.parse(res.stdout) as { streams?: Array<{ codec_type: string; width?: number; height?: number }> }).streams ?? [];
}

function ffmpeg(cwd: string, args: string[]): void {
  const res = spawnSync(FFMPEG, ["-y", "-v", "error", ...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`fixture ffmpeg failed: ${res.stderr}`);
}

describe("tool-layer case table (#261)", () => {
  it("has a case or a justified skip for every registered tool, and none for unknown tools", () => {
    const declared = (JSON.parse(readFileSync(join(process.cwd(), "mcp-tools.json"), "utf8")) as Array<{ name: string }>).map((t) => t.name);
    const cased = CASES.map((c) => c.name);
    expect(new Set(cased).size, "duplicate cases").toBe(cased.length);
    expect(declared.filter((n) => !cased.includes(n) && !(n in SKIPPED)), "tools with no case and no SKIPPED entry").toEqual([]);
    expect([...cased, ...Object.keys(SKIPPED)].filter((n) => !declared.includes(n)), "cases for tools that are not registered").toEqual([]);
    expect(cased.filter((n) => n in SKIPPED), "tools both cased and skipped").toEqual([]);
    for (const [name, reason] of Object.entries(SKIPPED)) expect(reason.length, `${name} needs a reason`).toBeGreaterThan(20);
    for (const c of CASES) if (c.expect === "error") expect(c.why, `${c.name} expects an error without saying why`).toBeTruthy();
    expect(ISSUE_261.filter((n) => !cased.includes(n))).toEqual([]);
  });

  it("its schema check catches a wrong type, a missing field, and a bad item", () => {
    const schema: JsonSchema = {
      type: "object",
      required: ["outputPath"],
      properties: { outputPath: { type: "string" }, frames: { type: "array", items: { type: "number" } } },
    };
    expect(violations(schema, { outputPath: "/x.mp4", frames: [1, 2.5] })).toEqual([]);
    expect(violations(schema, { frames: [] })).toEqual(["$.outputPath: required"]);
    expect(violations(schema, { outputPath: 1 })).toEqual(["$.outputPath: expected string, got integer"]);
    expect(violations(schema, { outputPath: "a", frames: ["x"] })).toEqual(["$.frames[0]: expected number, got string"]);
  });
});

describe.skipIf(!AVAILABLE)("every non-capture tool through the MCP client (#261)", { timeout: 300_000 }, () => {
  let home = "";
  let fx: Fx;
  let client: Client;
  const schemas = new Map<string, JsonSchema | undefined>();

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "sc-tool-layer-"));
    process.env.SCREENCAST_HOME = home;
    const dir = join(home, "fixtures");
    mkdirSync(dir, { recursive: true });
    const x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
    ffmpeg(dir, [
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=15:duration=3",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3:sample_rate=48000",
      ...x264, "-c:a", "aac", "-shortest", "av.mp4",
    ]);
    ffmpeg(dir, [
      "-f", "lavfi", "-i", "smptebars=size=320x240:rate=15:duration=3",
      "-f", "lavfi", "-i", "sine=frequency=660:duration=3:sample_rate=48000",
      ...x264, "-c:a", "aac", "-shortest", "av2.mp4",
    ]);
    ffmpeg(dir, ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=15:duration=2", ...x264, "v.mp4"]);
    ffmpeg(dir, ["-f", "lavfi", "-i", "color=c=red:size=64x64", "-frames:v", "1", "logo.png"]);
    ffmpeg(dir, ["-f", "lavfi", "-i", "color=c=blue:size=64x64", "-frames:v", "1", "logo2.png"]);
    ffmpeg(dir, ["-f", "lavfi", "-i", "sine=frequency=220:duration=4:sample_rate=48000", "music.wav"]);
    writeFileSync(join(dir, "subs.srt"), SRT);
    // A performance track for av.mp4, as start_recording perf: true writes it (#335).
    writeFileSync(join(dir, "av.perf.jsonl"), [0, 1, 2].map((t) => JSON.stringify({ t, sysCpu: 30, sysMem: 50, cpu: t === 1 ? 95 : 20, rssMB: 200 })).join("\n") + "\n");
    const events: InputEvent[] = [
      { t: 0.3, type: "move", x: 40, y: 40, inFrame: true },
      { t: 0.8, type: "down", x: 120, y: 80, inFrame: true, button: "left" },
      { t: 0.9, type: "up", x: 120, y: 80, inFrame: true, button: "left" },
      { t: 1.4, type: "key", x: 120, y: 80, inFrame: true, keys: "Ctrl+S" },
      { t: 2.2, type: "down", x: 200, y: 160, inFrame: true, button: "left" },
    ];
    writeFileSync(join(dir, "av.events.jsonl"), formatEventsJsonl(events));
    fx = {
      dir,
      av: join(dir, "av.mp4"),
      av2: join(dir, "av2.mp4"),
      v: join(dir, "v.mp4"),
      png: join(dir, "logo.png"),
      png2: join(dir, "logo2.png"),
      wav: join(dir, "music.wav"),
      srt: join(dir, "subs.srt"),
    };

    const { createServer } = await import("../../server.js");
    const { getStore } = await import("../../context.js");
    getStore().create({
      id: "rec-table",
      target: "full",
      outputPath: fx.av,
      fps: 15,
      quality: "standard",
      pid: null,
      status: "stopped",
      startedAt: new Date().toISOString(),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    // An MCP Apps client, so the app-only player_frames is listed too.
    client = new Client(
      { name: "tool-layer", version: "0.0.0" },
      { capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } },
    );
    await client.connect(clientSide);
    // Listing also primes the client's own outputSchema validation of callTool.
    for (let i = 0; i < 50 && !schemas.has("player_frames"); i++) {
      for (const t of (await client.listTools()).tools) schemas.set(t.name, t.outputSchema as JsonSchema | undefined);
      if (!schemas.has("player_frames")) await new Promise((r) => setTimeout(r, 20));
    }
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  // Hash every input fixture before and after each test so any tool call that
  // clobbers or mutates a source file fails the suite immediately.
  const fixtureFiles = () => [fx.av, fx.av2, fx.v, fx.png, fx.png2, fx.wav, fx.srt];
  const hashFixtures = () =>
    Object.fromEntries(fixtureFiles().map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]));
  let beforeHashes: Record<string, string> = {};
  beforeEach(() => {
    beforeHashes = hashFixtures();
  });
  afterEach(() => {
    expect(hashFixtures(), "an input fixture was modified during the test").toEqual(beforeHashes);
  });

  // A case whose engine this machine lacks (Windows OCR or speech, a whisper
  // model) is reported as skipped, not passed.
  for (const c of CASES) it.skipIf(c.when === false)(c.name, async (ctx) => {
    const name = c.name;
    // The client's default 60 s request timeout is shorter than a slow
    // Windows runner with coverage needs for some edits (#281).
    const res = await client.callTool({ name, arguments: c.args(fx) }, undefined, CALL_OPTS);
    const text = (res.content as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    // A device enumeration that hangs in the driver is an environment gap,
    // like a missing engine: the tool's timeout error is correct, the case
    // is skipped (#508).
    if (c.winOnly && WIN && res.isError && /timed out/i.test(text)) {
      expect(res.structuredContent).toBeUndefined();
      ctx.skip();
    }
    if (c.expect === "error" || (c.winOnly && !WIN && res.isError)) {
      expect(res.isError, text).toBe(true);
      expect(text.length).toBeGreaterThan(0);
      expect(res.structuredContent).toBeUndefined();
      return;
    }
    expect(res.isError ?? false, text).toBe(false);

    expect(schemas.has(name), `${name} is listed to an MCP Apps client`).toBe(true);
    const schema = schemas.get(name);
    if (schema) {
      expect(res.structuredContent, "a tool with an outputSchema returns structuredContent").toBeDefined();
      expect(violations(schema, res.structuredContent)).toEqual([]);
    }

    if (c.expect === "media") {
      const files = [...mediaPaths(res.structuredContent ?? JSON.parse(text))].filter((p) => !Object.values(fx).includes(p));
      expect(files.length, `no output media named in ${text.slice(0, 300)}`).toBeGreaterThan(0);
      for (const file of files.slice(0, 6)) {
        const streams = probeStreams(file);
        expect(streams.length, file).toBeGreaterThan(0);
        for (const s of streams.filter((x) => x.codec_type === "video")) {
          expect(s.width, file).toBeGreaterThan(0);
          expect(s.height, file).toBeGreaterThan(0);
        }
      }
    }
  });

  it("redact_region and callout turn a PNG into a PNG (#319)", async () => {
    // Red 64x64 logo: a black box over its top-left quarter, a white one for callout.
    const pixel = (file: string, x: number, y: number) =>
      [...spawnSync(FFMPEG, ["-v", "error", "-i", file, "-vf", `crop=1:1:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"]).stdout];
    const redacted = await client.callTool(
      { name: "redact_region", arguments: { input: fx.png, regions: [{ x: 0, y: 0, width: 32, height: 32, start: 5, end: 9 }] } },
      undefined,
      CALL_OPTS,
    );
    expect(redacted.isError ?? false).toBe(false);
    const r = (redacted.structuredContent as { outputPath: string }).outputPath;
    expect(extname(r)).toBe(".png");
    expect(pixel(r, 5, 5)).toEqual([0, 0, 0]); // time ranges are ignored for an image
    expect(pixel(r, 50, 50)[0]).toBeGreaterThan(200);

    const called = await client.callTool(
      { name: "callout", arguments: { input: fx.png, items: [{ type: "box", x: 0, y: 0, width: 32, height: 32, fill: true, color: "white" }] } },
      undefined,
      CALL_OPTS,
    );
    expect(called.isError ?? false).toBe(false);
    const c = (called.structuredContent as { outputPath: string }).outputPath;
    expect(extname(c)).toBe(".png");
    expect(pixel(c, 5, 5)).toEqual([255, 255, 255]);

    const bad = await client.callTool({ name: "redact_region", arguments: { input: fx.png, regions: [{ x: 0, y: 0, width: 8, height: 8 }], output: join(home, "x.mp4") } });
    expect(bad.isError).toBe(true);
  });

  it("sample_frames fps mode keeps both runs' frames in a reused outputDir (#283)", async () => {
    const outputDir = join(home, "reused-frames");
    const run = async () => {
      const res = await client.callTool({ name: "sample_frames", arguments: { input: fx.av, fps: 1, outputDir, returnImages: false } }, undefined, CALL_OPTS);
      expect(res.isError ?? false).toBe(false);
      return res.structuredContent as { frameCount: number; frames: string[] };
    };
    const first = await run();
    expect(first.frameCount).toBeGreaterThan(0);
    const firstBytes = first.frames.map((f) => readFileSync(f));
    const second = await run();
    expect(second.frameCount).toBe(first.frameCount);
    expect(second.frames.filter((f) => first.frames.includes(f))).toEqual([]);
    // The first run's frames are still there, unchanged.
    first.frames.forEach((f, i) => expect(readFileSync(f).equals(firstBytes[i]!)).toBe(true));
  });

  it("sample_frames fps mode: sparse runs seek (#468), and every run samples at start + i / fps (#512)", async () => {
    const long = join(fx.dir, "long20.mp4");
    ffmpeg(fx.dir, ["-f", "lavfi", "-i", "testsrc2=size=160x120:rate=5:duration=20", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "long20.mp4"]);
    const call = async (a: Record<string, unknown>) => {
      const res = await client.callTool({ name: "sample_frames", arguments: { input: long, returnImages: false, ...a } }, undefined, CALL_OPTS);
      expect(res.isError ?? false).toBe(false);
      return res.structuredContent as { frameCount: number; frames: string[]; mode: string };
    };
    const whole = await call({ fps: 0.2, outputDir: join(home, "sparse-a") });
    expect(whole.mode).toBe("fps=0.2");
    expect(whole.frames.map((f) => basename(f))).toEqual(["frame_00001.png", "frame_00002.png", "frame_00003.png", "frame_00004.png"]);
    // Distinct moments, not one frame repeated.
    expect(new Set(whole.frames.map((f) => readFileSync(f).toString("base64"))).size).toBe(4);
    const windowed = await call({ fps: 0.2, start: 5, end: 20, outputDir: join(home, "sparse-b") });
    expect(windowed.frameCount).toBe(3);
    // A high rate clamped to maxFrames turns sparse too, and keeps the cap.
    const capped = await call({ fps: 2, maxFrames: 4, outputDir: join(home, "sparse-c") });
    expect(capped.frameCount).toBe(4);
    // Dense runs (the fps filter) keep the same clock: frame i at start + i / fps (#512).
    const dense = await call({ fps: 1, outputDir: join(home, "dense-a") });
    expect(dense.frameCount).toBe(20);
    for (const t of [0, 7]) {
      const at = await call({ mode: "timestamps", timestamps: [t], outputDir: join(home, `dense-at-${t}`) });
      expect(readFileSync(dense.frames[t]!).equals(readFileSync(at.frames[0]!)), `frame at ${t}s`).toBe(true);
    }
  });

  it("clip checks segments against the length, and extract_audio needs audio for every format (#489)", async () => {
    const text = (r: Record<string, unknown>) => (r.content as Array<{ text?: string }>).map((c) => c.text).join("\n");
    const edits = () => (existsSync(join(home, "edits")) ? readdirSync(join(home, "edits")).length : 0);
    const before = edits();
    const past = await client.callTool({ name: "clip", arguments: { input: fx.av, segments: [{ start: 0, end: 1 }, { start: 60, end: 61 }] } }, undefined, CALL_OPTS);
    expect(past.isError).toBe(true);
    expect(text(past)).toMatch(/segment 2: starts at 60s, but the video is 3s long/);
    // Refused before the first clip was written.
    expect(edits()).toBe(before);
    const clamped = await client.callTool({ name: "clip", arguments: { input: fx.av, segments: [{ start: 2, end: 9 }] } }, undefined, CALL_OPTS);
    expect(clamped.isError ?? false, text(clamped)).toBe(false);
    const silent = await client.callTool({ name: "extract_audio", arguments: { input: fx.v, format: "mp3" } }, undefined, CALL_OPTS);
    expect(silent.isError).toBe(true);
    expect(text(silent)).toMatch(/Input has no audio stream: /);
  });

  it("says when an argument it was given does not apply (#489)", async () => {
    const warn = async (name: string, a: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: a }, undefined, CALL_OPTS);
      const sc = res.structuredContent as { warnings?: string[] } | undefined;
      expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
      return (sc?.warnings ?? []).join("\n");
    };
    expect(await warn("convert", { input: fx.v, format: "mp4", fps: 5 })).toMatch(/fps and width apply to format gif only/);
    expect(await warn("cut_idle", { input: fx.av, factor: 4, dryRun: true })).toMatch(/factor applies to action speed/);
    expect(await warn("contact_sheet", { input: fx.av, poster: true, count: 4, returnImage: false })).toMatch(/poster picks from the whole video; count ignored/);
    expect(await warn("clip", { input: fx.av, output: join(home, "one.mp4"), segments: [{ start: 0, end: 1 }, { start: 1, end: 2 }] })).toMatch(/output names a single clip/);
    // No warning when every argument applies.
    expect(await warn("convert", { input: fx.v, format: "gif", fps: 5 })).toBe("");
  });

  it("compose alignMarker reads chapters too and ignores case and outer spaces (#487)", async () => {
    const a = join(fx.dir, "align-a.mp4");
    copyFileSync(fx.av, a);
    writeMarkers(a, [{ t: 1, label: "Click Save" }]);
    // The second input has the moment only as an embedded chapter.
    writeFileSync(join(fx.dir, "align.ffmeta"), ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Open\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=500\nEND=3000\ntitle=click save\n");
    ffmpeg(fx.dir, ["-i", "av2.mp4", "-i", "align.ffmeta", "-map", "0", "-map_chapters", "1", "-c", "copy", "align-b.mp4"]);
    const res = await client.callTool({ name: "compose", arguments: { inputs: [{ path: a }, { path: join(fx.dir, "align-b.mp4") }], alignMarker: " CLICK SAVE " } }, undefined, CALL_OPTS);
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text).join("\n");
    expect(res.isError ?? false, text).toBe(false);
    const missing = await client.callTool({ name: "compose", arguments: { inputs: [{ path: a }, { path: fx.av2 }], alignMarker: "Click Save" } }, undefined, CALL_OPTS);
    expect(missing.isError).toBe(true);
    expect((missing.content as Array<{ text?: string }>).map((c) => c.text).join("\n")).toMatch(/Input 1: No marker "Click Save"/);
  });

  it("compose alignClock lines sessions up by when each started (#525)", async () => {
    const { getStore } = await import("../../context.js");
    const a = join(fx.dir, "clock-a.mp4");
    const b = join(fx.dir, "clock-b.mp4");
    copyFileSync(fx.av, a);
    copyFileSync(fx.av2, b);
    const base = { target: "full", fps: 30, quality: "standard" as const, pid: null, status: "stopped" as const, startedAt: new Date().toISOString() };
    getStore().create({ ...base, id: "clock-a", outputPath: a, videoStartMs: 1_000 });
    getStore().create({ ...base, id: "clock-b", outputPath: b, videoStartMs: 1_750 });
    const compose = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: "compose", arguments: args }, undefined, CALL_OPTS);
      return { isError: res.isError ?? false, text: (res.content as Array<{ text?: string }>).map((c) => c.text).join("\n"), data: res.structuredContent as Record<string, unknown> };
    };
    // One input by sessionId, one by path: the path finds its session.
    const ok = await compose({ inputs: [{ sessionId: "clock-a" }, { path: b }], alignClock: true });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.data).toMatchObject({ alignedOn: "clock", skipSec: [0.75, 0] });
    // A file no session recorded, and both alignments, are refused.
    expect((await compose({ inputs: [{ path: a }, { path: fx.av2 }], alignClock: true })).text).toMatch(/Input 1: alignClock needs a recording this server made/);
    // A paused session holds its last frame through the 2 s pause and lines up by its first part (#591).
    getStore().update("clock-b", { segments: { parts: [{ path: b, startMs: 1_750, durationSec: 1.5 }, { path: `${b}.parts/part-001.mp4`, startMs: 5_250, durationSec: 1.5 }], joined: true } } as never);
    const paused = await compose({ inputs: [{ path: a }, { sessionId: "clock-b" }], alignClock: true });
    expect(paused.isError, paused.text).toBe(false);
    expect(paused.data).toMatchObject({ alignedOn: "clock", skipSec: [0.75, 0], filledPauses: [{ input: 1, pauses: [{ atSec: 1.5, sec: 2 }] }] });
    expect(Number(paused.data.durationSec)).toBeCloseTo(5, 0);
    expect((await compose({ inputs: [{ path: a }, { path: b }], alignClock: true, alignMarker: "x" })).text).toContain("Use alignMarker or alignClock, not both.");
    expect((await compose({ inputs: [{ path: a }, { path: b, sessionId: "clock-b" }] })).text).toContain("Input 1: give exactly one of path or sessionId.");
  });

  it("compose alignClock: staggered starts, no overlap, no start time (#546)", async () => {
    const { getStore } = await import("../../context.js");
    const base = { target: "full", fps: 30, quality: "standard" as const, pid: null, status: "stopped" as const, startedAt: new Date().toISOString() };
    const files = ["c1", "c2", "c3", "c4"].map((n) => join(fx.dir, `${n}.mp4`));
    files.forEach((f, i) => copyFileSync(i % 2 ? fx.av2 : fx.av, f));
    // Both inputs are 3 s long.
    getStore().create({ ...base, id: "c1", outputPath: files[0]!, videoStartMs: 1_000 });
    getStore().create({ ...base, id: "c2", outputPath: files[1]!, videoStartMs: 1_500 });
    getStore().create({ ...base, id: "c3", outputPath: files[2]!, videoStartMs: 2_200 });
    getStore().create({ ...base, id: "c4", outputPath: files[3]!, videoStartMs: 10_000 });
    getStore().create({ ...base, id: "c5", outputPath: files[3]!.replace("c4", "c5") });
    copyFileSync(fx.av, files[3]!.replace("c4", "c5"));
    const compose = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: "compose", arguments: args }, undefined, CALL_OPTS);
      return { isError: res.isError ?? false, text: (res.content as Array<{ text?: string }>).map((c) => c.text).join("\n"), data: res.structuredContent as Record<string, unknown> };
    };
    const three = await compose({ inputs: [{ sessionId: "c1" }, { sessionId: "c2" }, { sessionId: "c3" }], alignClock: true, layout: "grid" });
    expect(three.isError, three.text).toBe(false);
    expect(three.data.skipSec).toEqual(clockSkips([1_000, 1_500, 2_200]));
    expect(three.data.skipSec).toEqual([1.2, 0.7, 0]);
    // The longest, after the skips, is the input that started last: 3 s.
    expect(three.data.durationSec).toBe(3);
    for (const endWith of ["longest", "shortest"]) {
      const apart = await compose({ inputs: [{ sessionId: "c1" }, { sessionId: "c4" }], alignClock: true, endWith });
      expect(apart.isError).toBe(true);
      expect(apart.text).toContain("The recordings do not overlap: input 0 ended before input 1 started.");
    }
    expect((await compose({ inputs: [{ sessionId: "c1" }, { sessionId: "c5" }], alignClock: true })).text).toContain("session c5 has no recorded start time");
  });

  it("contact_sheet and sample_frames look only inside start-end (#399)", async () => {
    const sheet = await client.callTool({ name: "contact_sheet", arguments: { input: fx.av, count: 4, start: 1, end: 2, returnImage: false } }, undefined, CALL_OPTS);
    expect(sheet.isError ?? false).toBe(false);
    const s = sheet.structuredContent as { frameTimes: number[]; window: { start: number; end: number } };
    expect(s.window).toEqual({ start: 1, end: 2 });
    expect(s.frameTimes).toEqual([1.125, 1.375, 1.625, 1.875]);
    const frames = await client.callTool({ name: "sample_frames", arguments: { input: fx.av, fps: 4, start: 1, end: 2, returnImages: false } }, undefined, CALL_OPTS);
    expect(frames.isError ?? false).toBe(false);
    const f = frames.structuredContent as { frameCount: number; window: { start: number; end: number } };
    expect(f.window).toEqual({ start: 1, end: 2 });
    expect(f.frameCount).toBeGreaterThanOrEqual(3);
    expect(f.frameCount).toBeLessThanOrEqual(5);
    const bad = await client.callTool({ name: "contact_sheet", arguments: { input: fx.av, start: 9 } }, undefined, CALL_OPTS);
    expect(bad.isError).toBe(true);
  });

  // Outputs are confined per tool, not centrally (argPaths.ts): call every
  // tool that takes output/outputDir with a path outside the allowed set and
  // expect a refusal that wrote nothing (#398).
  it("every tool refuses an output outside the allowed directories (#398)", async () => {
    const { setClientRoots } = await import("../../utils/paths.js");
    const outside = mkdtempSync(join(tmpdir(), "sc-outside-"));
    /** Extension a tool accepts for `output`, when not .mp4. */
    const EXT: Record<string, string> = {
      convert: ".gif", export_gif: ".gif", extract_audio: ".wav", translate_subtitles: ".srt", transcribe: ".srt",
      step_guide: ".md", screen_diff: ".png", contact_sheet: ".png", chapters: ".mp4",
    };
    /** Extra arguments that take a case past its read-only path to the write. */
    const EXTRA: Record<string, Record<string, unknown>> = {
      translate_subtitles: { language: "spa", translations: ["Hola", "Segunda"] },
      // output names the clip only for a single segment.
      clip: { segments: [{ start: 0, end: 1 }] },
    };
    /** Cased tools that cannot reach their write on a fixture, and why. */
    const NO_WRITE: Record<string, string> = {
      save_replay: "needs a live capture with a replay buffer; refused before any output is resolved",
      cut_idle: "the fixture has no idle stretch, so it returns before resolving an output",
    };
    const checked: string[] = [];
    const wrong: string[] = [];
    // A client whose roots list is empty: SCREENCAST_HOME stays writable, nothing else.
    setClientRoots([]);
    try {
      for (const t of (await client.listTools()).tools) {
        const props = Object.keys((t.inputSchema as JsonSchema).properties ?? {});
        const key = props.includes("output") ? "output" : props.includes("outputDir") ? "outputDir" : null;
        if (!key) continue;
        const c = CASES.find((x) => x.name === t.name);
        if (!c || c.when === false || t.name in NO_WRITE) continue;
        const target = key === "output" ? join(outside, `${t.name}${EXT[t.name] ?? ".mp4"}`) : join(outside, t.name);
        const res = await client.callTool(
          { name: t.name, arguments: { ...c.args(fx), ...EXTRA[t.name], [key]: target } },
          undefined,
          CALL_OPTS,
        );
        const text = (res.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("\n");
        if (!res.isError || !/outside the allowed directories/.test(text)) wrong.push(`${t.name}: ${text.slice(0, 160)}`);
        checked.push(t.name);
      }
      expect(wrong, "tools that did not refuse an output outside the roots").toEqual([]);
      expect(readdirSync(outside), "files written outside the roots").toEqual([]);
      // add_marker has no output field: it writes a sidecar next to its input.
      const video = join(outside, "elsewhere.mp4");
      copyFileSync(fx.av, video);
      const marker = await client.callTool({ name: "add_marker", arguments: { input: video, label: "x", at: 1 } });
      const markerText = (marker.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("\n");
      expect(marker.isError, markerText).toBe(true);
      expect(markerText).toMatch(/outside the allowed directories/);
      expect(readdirSync(outside)).toEqual(["elsewhere.mp4"]);
    } finally {
      setClientRoots(null);
      rmSync(outside, { recursive: true, force: true });
    }
    // Every cased writing tool, including translate_subtitles, which checks by hand.
    expect(checked).toEqual(expect.arrayContaining(["trim", "translate_subtitles", "sample_frames", "pipeline"]));
  });

  it("every writing tool refuses output == input, even with overwrite: true", async () => {
    const firstInputOf = (args: Record<string, unknown>): string | undefined => {
      if (typeof args.input === "string") return args.input;
      if (typeof args.video === "string") return args.video;
      if (typeof args.inputA === "string") return args.inputA;
      if (Array.isArray(args.inputs)) {
        const first = args.inputs[0];
        if (typeof first === "string") return first;
        if (first && typeof first === "object" && typeof (first as { path?: unknown }).path === "string") {
          return (first as { path: string }).path;
        }
      }
      if (Array.isArray(args.clips)) {
        const first = args.clips[0];
        if (typeof first === "string") return first;
        if (first && typeof first === "object" && typeof (first as { file?: unknown }).file === "string") {
          return (first as { file: string }).file;
        }
      }
      return undefined;
    };
    const EXTRA: Record<string, Record<string, unknown>> = {
      translate_subtitles: { language: "spa", translations: ["Hola", "Segunda"] },
      clip: { segments: [{ start: 0, end: 1 }] },
      convert: { format: "mp4" },
      extract_audio: { format: "wav", input: fx.wav },
    };
    const NO_INPUT_FILE = new Set(["save_replay", "title_card", "cut_idle"]);
    const wrong: string[] = [];
    for (const t of (await client.listTools()).tools) {
      const props = Object.keys((t.inputSchema as JsonSchema).properties ?? {});
      if (!props.includes("output")) continue;
      const c = CASES.find((x) => x.name === t.name);
      if (!c || c.when === false || NO_INPUT_FILE.has(t.name)) continue;
      const baseArgs = { ...c.args(fx), ...EXTRA[t.name] };
      const target = firstInputOf(baseArgs);
      if (!target) continue;
      const res = await client.callTool(
        { name: t.name, arguments: { ...baseArgs, output: target, overwrite: true } },
        undefined,
        CALL_OPTS,
      );
      const text = (res.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("\n");
      if (!res.isError || !/resolves to an input file/i.test(text)) wrong.push(`${t.name}: ${text.slice(0, 160)}`);
    }
    expect(wrong, "tools that did not refuse output == input").toEqual([]);
  });

  it("screen_diff leaves ignoreRegions out of the diff (#400)", async () => {
    const diff = async (ignoreRegions?: Array<{ x: number; y: number; width: number; height: number }>) => {
      const res = await client.callTool({ name: "screen_diff", arguments: { a: fx.png, b: fx.png2, returnImage: false, ...(ignoreRegions && { ignoreRegions }) } });
      expect(res.isError ?? false).toBe(false);
      return res.structuredContent as { identical: boolean; regions: unknown[]; meanDiff: number };
    };
    expect((await diff()).identical).toBe(false);
    const half = await diff([{ x: 0, y: 0, width: 32, height: 64 }]);
    expect(half.identical).toBe(false);
    expect(half.regions).toEqual([{ x: 32, y: 0, width: 32, height: 64 }]);
    const all = await diff([{ x: 0, y: 0, width: 64, height: 64 }]);
    expect(all.identical).toBe(true);
    expect(all.meanDiff).toBe(0);
  });

  it("translate_subtitles writes, refuses, and keeps cue timings (#398)", async () => {
    const call = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: "translate_subtitles", arguments: { input: fx.srt, ...args } });
      const text = (res.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("\n");
      return { res, text };
    };
    const translations = ["Hola", "Segunda línea"];
    const noLang = await call({ translations });
    expect(noLang.res.isError).toBe(true);
    expect(noLang.text).toMatch(/needs language/);
    const badExt = await call({ translations, language: "spa", output: join(fx.dir, "out.txt") });
    expect(badExt.res.isError).toBe(true);
    expect(badExt.text).toMatch(/\.srt/);

    const output = join(fx.dir, "subs.translated.srt");
    const ok = await call({ translations, language: "spa", output });
    expect(ok.res.isError ?? false, ok.text).toBe(false);
    const written = readFileSync(output, "utf8");
    expect(written).toContain("00:00:00,200 --> 00:00:01,200");
    expect(written).toContain("00:00:01,500 --> 00:00:02,500");
    expect(written).toContain("Hola");
    expect(written).toContain("Segunda línea");

    const again = await call({ translations, language: "spa", output });
    expect(again.res.isError).toBe(true);
    expect(again.text).toMatch(/already exists/);
    const replaced = await call({ translations: ["A", "B"], language: "spa", output, overwrite: true });
    expect(replaced.res.isError ?? false, replaced.text).toBe(false);
    expect(readFileSync(output, "utf8")).toMatch(/^A$/m);

    // #486: a relative output lands in SCREENCAST_HOME (its folder created), not the server's cwd.
    const relative = await call({ translations, language: "spa", output: "t486/subs.spa.srt" });
    expect(relative.res.isError ?? false, relative.text).toBe(false);
    expect(readFileSync(join(home, "edits", "t486", "subs.spa.srt"), "utf8")).toContain("Hola");
  });
});
