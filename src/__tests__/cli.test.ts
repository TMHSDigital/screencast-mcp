/**
 * #179: the headless CLI's argument parsing and the small helpers around it.
 * Recording itself goes through the same tool handlers the server tests cover.
 */
import { describe, it, expect } from "vitest";
import {
  CliUsageError,
  firstSentence,
  formatToolHelp,
  formatToolList,
  isCliInvocation,
  parseCliArgs,
  parseToolArgs,
  runCli,
  runDoctor,
  schemaType,
  tailWindow,
  type ToolClient,
  USAGE,
} from "../cli.js";

function recordOpts(argv: string[]) {
  const cmd = parseCliArgs(argv);
  if (cmd.kind !== "record") throw new Error(`expected record, got ${cmd.kind}`);
  return cmd.options;
}

describe("isCliInvocation", () => {
  it("keeps the stdio server the default", () => {
    expect(isCliInvocation([])).toBe(false);
    // Unknown arguments are not a CLI call either: clients may pass anything.
    expect(isCliInvocation(["--stdio"])).toBe(false);
  });
  it.each(["record", "call", "tools", "doctor", "setup", "help", "--help", "-h", "--version", "-v"])("treats %s as the CLI", (sub) => {
    expect(isCliInvocation([sub])).toBe(true);
  });
});

describe("parseCliArgs record", () => {
  it("applies the defaults", () => {
    expect(recordOpts(["record", "--", "npm", "test"])).toEqual({
      target: "full",
      fps: 15,
      outDir: "screencast-evidence",
      artifacts: "failure",
      lastSec: 30,
      gif: true,
      contactSheet: true,
      discardOnSuccess: false,
      ocrErrors: false,
      redactSecrets: false,
      command: ["npm", "test"],
    });
  });
  it("reads --redact-secrets and --secret-pattern (#322)", () => {
    expect(recordOpts(["record", "--redact-secrets", "--secret-pattern=sk-[a-z]+", "--", "x"])).toMatchObject({ redactSecrets: true, secretPattern: "sk-[a-z]+" });
  });
  it("honours a value on an on/off switch (#584)", () => {
    expect(recordOpts(["record", "--discard-on-success=false", "--", "x"]).discardOnSuccess).toBe(false);
    expect(recordOpts(["record", "--discard-on-success=0", "--", "x"]).discardOnSuccess).toBe(false);
    expect(recordOpts(["record", "--discard-on-success=true", "--", "x"]).discardOnSuccess).toBe(true);
    expect(recordOpts(["record", "--redact-secrets=yes", "--", "x"]).redactSecrets).toBe(true);
    expect(() => recordOpts(["record", "--discard-on-success=maybe", "--", "x"])).toThrow(/is a switch/);
  });

  it("reads every option, in both --flag value and --flag=value forms", () => {
    const o = recordOpts([
      "record", "--target", "window:My App", "--fps=30", "--out", "ev", "--artifacts=always",
      "--last", "12.5", "--no-gif", "--no-contact-sheet", "--discard-on-success", "--max-duration=600",
      "--", "dotnet", "test", "--filter", "UI",
    ]);
    expect(o).toMatchObject({
      target: "window:My App", fps: 30, outDir: "ev", artifacts: "always", lastSec: 12.5,
      gif: false, contactSheet: false, discardOnSuccess: true, maxDurationSec: 600,
      command: ["dotnet", "test", "--filter", "UI"],
    });
  });
  it("reads --replay, --backend, --quality, --audio and --elements (#401)", () => {
    const o = recordOpts(["record", "--replay", "120", "--backend=ddagrab", "--quality", "draft", "--audio", "--elements", "--", "x"]);
    expect(o).toMatchObject({ replaySec: 120, backend: "ddagrab", quality: "draft", audio: true, elements: true });
    // auto is the default: nothing is forwarded, and a later auto clears an earlier choice.
    expect(recordOpts(["record", "--backend", "auto", "--", "x"])).not.toHaveProperty("backend");
    expect(recordOpts(["record", "--backend", "wgc", "--backend=auto", "--", "x"])).not.toHaveProperty("backend");
    // The bounds are start_recording's replayBufferSec bounds; --last may come after --replay.
    expect(recordOpts(["record", "--replay", "4", "--last", "4", "--", "x"]).replaySec).toBe(4);
    expect(recordOpts(["record", "--replay=3600", "--", "x"]).replaySec).toBe(3600);
    expect(recordOpts(["record", "--replay", "60", "--last", "0", "--", "x"])).toMatchObject({ replaySec: 60, lastSec: 0 });
  });
  it("documents the new record options and window targets in the help (#401)", () => {
    for (const text of ["--replay <sec>", "--backend <name>", "--quality <preset>", "--audio", "--elements", "window:exe=<app.exe>", "window:hwnd=<n>"]) {
      expect(USAGE).toContain(text);
    }
    expect(USAGE).toMatch(/--replay[\s\S]*integer 4-3600[\s\S]*gdigrab or\s+ddagrab, not wgc/);
  });
  it("keeps flags after -- as part of the command", () => {
    expect(recordOpts(["record", "--", "npx", "vitest", "--fps", "3"]).command).toEqual(["npx", "vitest", "--fps", "3"]);
  });
  it.each([
    [["record"], /needs a command after --/],
    [["record", "--target", "full"], /needs a command after --/],
    [["record", "--"], /needs a command after --/],
    [["record", "--fps", "0", "--", "x"], /--fps must be an integer 1-120/],
    [["record", "--fps", "2.5", "--", "x"], /--fps must be an integer/],
    [["record", "--last", "-1", "--", "x"], /--last must be a number >= 0/],
    [["record", "--artifacts", "sometimes", "--", "x"], /failure, always, or never/],
    [["record", "--target", "--", "x"], /--target needs a value/],
    [["record", "--bogus", "--", "x"], /Unknown record option "--bogus"/],
    [["record", "--replay", "3", "--last", "0", "--", "x"], /--replay must be an integer 4-3600/],
    [["record", "--replay", "3601", "--", "x"], /--replay must be an integer 4-3600/],
    [["record", "--replay", "60.5", "--", "x"], /--replay must be an integer 4-3600/],
    [["record", "--replay", "--", "x"], /--replay needs a value/],
    // The default --last is 30, so a shorter buffer needs a shorter --last.
    [["record", "--replay", "20", "--", "x"], /--replay \(20\) must be at least --last \(30\)/],
    [["record", "--last", "90", "--replay", "60", "--", "x"], /--replay \(60\) must be at least --last \(90\)/],
    [["record", "--replay", "60", "--backend", "wgc", "--", "x"], /--replay needs --backend gdigrab or ddagrab/],
    [["record", "--replay", "60", "--perf", "--", "x"], /--replay cannot be combined with --perf or --log/],
    [["record", "--log", "app.log", "--replay", "60", "--", "x"], /--replay cannot be combined with --perf or --log/],
    [["record", "--backend", "x11grab", "--", "x"], /--backend must be auto, gdigrab, ddagrab, or wgc, got "x11grab"/],
    [["record", "--quality", "ultra", "--", "x"], /--quality must be draft, standard, or high, got "ultra"/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(CliUsageError);
    expect(() => parseCliArgs(argv)).toThrow(message);
  });
});

describe("parseCliArgs other commands", () => {
  it("parses call, help, and version", () => {
    expect(parseCliArgs(["call", "doctor"])).toEqual({ kind: "call", tool: "doctor", args: undefined });
    expect(parseCliArgs(["call", "trim", '{"input":"a.mp4","start":1}'])).toEqual({ kind: "call", tool: "trim", args: '{"input":"a.mp4","start":1}' });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["record", "--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["-v"])).toEqual({ kind: "version" });
  });
  it("parses review with a path or session, and --no-open (#467)", () => {
    expect(parseCliArgs(["review", "rec.mp4"])).toEqual({ kind: "review", target: "rec.mp4", open: true });
    expect(parseCliArgs(["review", "--no-open", "rec-1"])).toEqual({ kind: "review", target: "rec-1", open: false });
    expect(() => parseCliArgs(["review"])).toThrow(/one video path or session id/);
    expect(() => parseCliArgs(["review", "a.mp4", "b.mp4"])).toThrow(/one video path or session id/);
  });
  it("rejects call without a tool or with stray arguments", () => {
    expect(() => parseCliArgs(["call"])).toThrow(/needs a tool name/);
    // #447: one call and exit would leave the capture running with no owner.
    expect(() => parseCliArgs(["call", "start_recording", '{"target":"full"}'])).toThrow(/cannot run start_recording.*screencast-mcp record/);
    expect(() => parseCliArgs(["call", "trim", "{}", "extra"])).toThrow(/one JSON argument/);
  });
  it("parses tools, doctor and call <tool> --help (#495)", () => {
    expect(parseCliArgs(["tools"])).toEqual({ kind: "tools" });
    expect(() => parseCliArgs(["tools", "x"])).toThrow(/no arguments/);
    expect(parseCliArgs(["doctor"])).toEqual({ kind: "doctor", json: false });
    expect(parseCliArgs(["doctor", "--json"])).toEqual({ kind: "doctor", json: true });
    expect(() => parseCliArgs(["doctor", "--fix"])).toThrow(/only --json/);
    expect(parseCliArgs(["call", "trim", "--help"])).toEqual({ kind: "tool-help", tool: "trim" });
    expect(parseCliArgs(["call", "trim", "-h"])).toEqual({ kind: "tool-help", tool: "trim" });
  });
});

describe("tool listings (#495)", () => {
  it("cuts a description at its first sentence, not at e.g. or a decimal", () => {
    expect(firstSentence("Burn subtitles (e.g. from transcribe) in. More.")).toBe("Burn subtitles (e.g. from transcribe) in.");
    expect(firstSentence("Wait 0.5 s for it.\nSecond line")).toBe("Wait 0.5 s for it.");
    expect(firstSentence("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
    expect(firstSentence(undefined)).toBe("");
  });
  it("names schema types briefly", () => {
    expect(schemaType({ type: "string" })).toBe("string");
    expect(schemaType({ type: "string", enum: ["a", "b"] })).toBe("a|b");
    expect(schemaType({ type: "array", items: { type: "number" } })).toBe("array of number");
    expect(schemaType({ anyOf: [{ type: "string" }, { type: "number" }, { type: "string" }] })).toBe("string or number");
    expect(schemaType({})).toBe("any");
  });
  it("lists tools sorted, one line each, and a tool's arguments required first", () => {
    const tools = [
      { name: "zoom", description: "Zoom in. Long details.", inputSchema: {} },
      { name: "add_marker", description: "Mark a moment.", inputSchema: {} },
    ];
    expect(formatToolList(tools)).toBe("add_marker  Mark a moment.\nzoom        Zoom in.");
    const help = formatToolHelp({
      name: "trim",
      description: "Cut a video. More.",
      inputSchema: { properties: { start: { type: "number", description: "Start s." }, input: { type: "string", description: "Source." } }, required: ["input"] },
    });
    expect(help.split("\n").slice(0, 5)).toEqual(["trim: Cut a video.", "", "Arguments:", "  input (required)  string  Source.", "  start             number  Start s."]);
  });
});

describe("doctor (#495)", () => {
  function fake(structured: Record<string, unknown>, isError = false): ToolClient {
    return { call: async () => ({ isError, text: isError ? "boom" : "", structured }), close: async () => {} };
  }
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) } };
  }
  it("exits 1 and lists the problems when the report is not ok", async () => {
    const a = io();
    expect(await runDoctor(fake({ ok: false, problems: ["no gdigrab", "low disk"] }), false, a.io)).toBe(1);
    expect(a.out.join("")).toBe("doctor: 2 problem(s):\n- no gdigrab\n- low disk\n");
  });
  it("exits 0 when ok, and --json prints the full report", async () => {
    const a = io();
    expect(await runDoctor(fake({ ok: true, problems: [], ffmpeg: { version: "8" } }), true, a.io)).toBe(0);
    expect(JSON.parse(a.out.join(""))).toEqual({ ok: true, problems: [], ffmpeg: { version: "8" } });
  });
  it("exits 1 on a tool error", async () => {
    const a = io();
    expect(await runDoctor(fake({}, true), false, a.io)).toBe(1);
    expect(a.err.join("")).toBe("boom\n");
  });
});

describe("helpers", () => {
  it("tailWindow covers the last N seconds, or everything", () => {
    expect(tailWindow(100, 30)).toEqual({ start: 70, duration: 30 });
    expect(tailWindow(20, 30)).toEqual({});
    expect(tailWindow(100, 0)).toEqual({});
    expect(tailWindow(null, 30)).toEqual({});
    expect(tailWindow(10.1234, 2)).toEqual({ start: 8.123, duration: 2 });
  });
  it("parseToolArgs makes a missing @file a usage error (#622)", () => {
    const missing = () => {
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    };
    expect(() => parseToolArgs("@nope.json", missing)).toThrow(CliUsageError);
    expect(() => parseToolArgs("@nope.json", missing)).toThrow(/Could not read the tool arguments from nope.json/);
  });

  it("parseToolArgs reads inline JSON or @file and insists on an object", () => {
    expect(parseToolArgs(undefined)).toEqual({});
    expect(parseToolArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseToolArgs("@steps.json", (p) => (p === "steps.json" ? '{"steps":[]}' : ""))).toEqual({ steps: [] });
    expect(() => parseToolArgs("[1]")).toThrow(/JSON object/);
    expect(() => parseToolArgs("{nope")).toThrow(/not valid JSON/);
  });
});

describe("runCli", () => {
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) } };
  }
  it("prints usage and the version", async () => {
    const a = io();
    expect(await runCli(["--help"], a.io)).toBe(0);
    expect(a.out.join("")).toBe(USAGE);
    const b = io();
    expect(await runCli(["--version"], b.io)).toBe(0);
    expect(b.out.join("")).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
  it("exits 2 with a message on a usage error", async () => {
    const a = io();
    expect(await runCli(["record", "--fps", "x", "--", "true"], a.io)).toBe(2);
    expect(a.err.join("")).toMatch(/--fps must be/);
  });
  it("calls a tool in-process and reports a tool error as exit 1", async () => {
    const a = io();
    expect(await runCli(["call", "get_media_info", '{"input":"definitely-missing.mp4"}'], a.io)).toBe(1);
    expect(a.err.join("")).toMatch(/not found|ffprobe|ffmpeg/i);
  });
  it("lists the registered tools and one tool's arguments (#495)", async () => {
    const a = io();
    expect(await runCli(["tools"], a.io)).toBe(0);
    const lines = a.out.join("").trim().split("\n");
    expect(lines.length).toBeGreaterThan(50);
    expect(lines.some((l) => l.startsWith("trim "))).toBe(true);
    const b = io();
    expect(await runCli(["call", "trim", "--help"], b.io)).toBe(0);
    expect(b.out.join("")).toMatch(/^trim: [\s\S]*input \(required\)\s+string/);
    const c = io();
    expect(await runCli(["call", "no_such_tool", "--help"], c.io)).toBe(2);
    expect(c.err.join("")).toMatch(/no tool named no_such_tool/);
  });
});
