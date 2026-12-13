/**
 * #257: record's robustness: --max-duration bounds, --command-env, cmd.exe
 * escaping, and evidence.json's status/endReason with a warning when the
 * recording ended before the command did. #268: OCR'd error lines.
 * runRecord gets a fake MCP client, so nothing is captured.
 */
import { afterEach, describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  secretQuery,
  commandLine,
  displayCommand,
  earlyEndWarning,
  errorLines,
  parseCliArgs,
  runRecord,
  type Evidence,
  type RecordOptions,
  type ToolClient,
} from "../cli.js";

function recordOpts(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const cmd = parseCliArgs(argv, env);
  if (cmd.kind !== "record") throw new Error(`expected record, got ${cmd.kind}`);
  return cmd.options;
}

describe("record options", () => {
  it("validates --max-duration as an integer within start_recording's bounds", () => {
    expect(recordOpts(["record", "--max-duration", "0", "--", "x"]).maxDurationSec).toBe(0);
    expect(recordOpts(["record", "--max-duration", "604800", "--", "x"]).maxDurationSec).toBe(604800);
    for (const bad of ["90.5", "-1", "604801", "abc", ""]) {
      expect(() => parseCliArgs(["record", `--max-duration=${bad}`, "--", "x"], {})).toThrow(
        /--max-duration must be an integer 0-604800/,
      );
    }
  });

  it("parses --events, --perf and repeatable --log (#355)", () => {
    const o = recordOpts(["record", "--events", "--perf", "--log", "app.log", "--log=server.log", "--", "x"]);
    expect(o).toMatchObject({ events: true, perf: true, logs: ["app.log", "server.log"] });
    expect(recordOpts(["record", "--", "x"]).logs).toBeUndefined();
  });

  it("reads the command from --command-env verbatim", () => {
    const env = { SC_COMMAND: 'npx playwright test -g "a & b"' };
    const o = recordOpts(["record", "--command-env", "SC_COMMAND", "--ocr-errors"], env);
    expect(o.command).toEqual(['npx playwright test -g "a & b"']);
    expect(o.ocrErrors).toBe(true);
    expect(commandLine(o.command, "win32")).toBe('npx playwright test -g "a & b"');
    expect(() => parseCliArgs(["record", "--command-env", "NOPE"], {})).toThrow(/unset or empty/);
    expect(() => parseCliArgs(["record", "--command-env", "SC_COMMAND", "--", "x"], env)).toThrow(/not both/);
    expect(() => parseCliArgs(["record", "--target", "full"], {})).toThrow(/needs a command after --/);
  });
});

describe("commandLine", () => {
  it("keeps a single argument verbatim", () => {
    expect(commandLine(["npm test && npm run e2e"], "win32")).toBe("npm test && npm run e2e");
    expect(commandLine(["npm test && npm run e2e"], "linux")).toBe("npm test && npm run e2e");
  });

  it("escapes for cmd.exe: MSVC quoting, then ^ on metacharacters", () => {
    expect(commandLine(["node", "-e", "process.exit(3)"], "win32")).toBe('node -e ^"process.exit^(3^)^"');
    // An embedded quote is \" for the program, and cmd never sees a live quote.
    expect(commandLine(["app.exe", 'say "hi & bye"'], "win32")).toBe('app.exe ^"say^ \\^"hi^ ^&^ bye\\^"^"');
    // Trailing backslashes are doubled so they do not escape the closing quote.
    expect(commandLine(["app.exe", "C:\\Program Files\\"], "win32")).toBe('app.exe ^"C:\\Program^ Files\\\\^"');
    expect(commandLine(["app.exe", ""], "win32")).toBe('app.exe ^"^"');
    expect(commandLine(["dotnet", "test", "--filter", "UI"], "win32")).toBe("dotnet test --filter UI");
    // npm/npx/.cmd shims re-parse %*, so they get a second round of carets.
    expect(commandLine(["npx", "vitest", "-t", "a & b"], "win32")).toBe('npx vitest -t ^^^"a^^^ ^^^&^^^ b^^^"');
  });

  it("quotes a Windows program path that needs it", () => {
    // node runs the line through cmd.exe /d /s /c, which strips only the outer
    // quotes, so the program keeps its own quotes and the space stays inside them.
    expect(commandLine(["C:\\Program Files\\nodejs\\node.exe", "-e", "process.exit(0)"], "win32")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" -e ^"process.exit^(0^)^"',
    );
    // Plain quoting, not ^ escaping: a caret-escaped quote would not open a
    // quoted run, and cmd would split the path at the space.
    expect(commandLine(["C:\\tools\\a&b\\app.exe", "--help"], "win32")).toBe('"C:\\tools\\a&b\\app.exe" --help');
    // A program that needs no quoting stays bare.
    expect(commandLine(["C:\\Windows\\system32\\where.exe", "node"], "win32")).toBe(
      "C:\\Windows\\system32\\where.exe node",
    );
  });

  it("single-quotes for sh elsewhere", () => {
    expect(commandLine(["node", "-e", "process.exit(3)"], "linux")).toBe("node -e 'process.exit(3)'");
    expect(commandLine(["echo", "it's"], "linux")).toBe("echo 'it'\\''s'");
  });

  it("displayCommand is the readable form for evidence.json", () => {
    expect(displayCommand(["node", "-e", 'say "hi"'])).toBe('node -e "say \\"hi\\""');
    expect(displayCommand(["npm test && npm run e2e"])).toBe("npm test && npm run e2e");
  });
});

describe("helpers", () => {
  it("earlyEndWarning flags a recording that ended before the command", () => {
    expect(earlyEndWarning("stopped", "stopped", 12)).toBeNull();
    expect(earlyEndWarning(null, null, null)).toBeNull();
    expect(earlyEndWarning("stopped", "max_duration", 3600)).toMatch(/max-duration cap at 3600 s.*not the end of the run/);
    expect(earlyEndWarning("failed", "crashed", 40)).toMatch(/recording failed at 40 s/);
    expect(earlyEndWarning("stopped", "window_closed", null)).toMatch(/window closed/);
  });

  it("errorLines puts the latest first, dedupes, and masks secrets", () => {
    expect(
      errorLines([
        { t: 1, line: "Error: old" },
        { t: 5, line: "Error: token=sk-abcdef123456" },
        { t: 3, line: "error:   OLD" },
        { t: 4, line: "  " },
      ]),
    ).toEqual(["Error: [REDACTED]", "error:   OLD"]);
  });
});

describe("runRecord evidence", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  type Responses = Record<string, Record<string, unknown> | Error>;

  async function run(responses: Responses, exitCode: number, extra: Partial<RecordOptions> = {}) {
    const outDir = mkdtempSync(join(tmpdir(), "sc-cli-"));
    dirs.push(outDir);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const client: ToolClient = {
      async call(name, args) {
        calls.push({ name, args });
        const r = responses[name];
        if (r instanceof Error) return { isError: true, text: r.message, structured: undefined };
        return { isError: false, text: "", structured: r ?? {} };
      },
      close: async () => undefined,
    };
    const err: string[] = [];
    let t = 1000;
    const code = await runRecord(
      { ...recordOpts(["record", "--", "x"]), outDir, ...extra },
      { out: () => undefined, err: (s) => void err.push(s) },
      { connect: async () => client, run: async () => exitCode, now: () => (t += 5000) },
    );
    const evidence = JSON.parse(readFileSync(join(outDir, "evidence.json"), "utf8")) as Evidence;
    return { code, evidence, calls, err: err.join("") };
  }

  const started = { sessionId: "s1", outputPath: "rec.mp4" };

  it("names the capture's own error when it crashed before the command ended (#570)", async () => {
    const r = await run(
      {
        start_recording: started,
        stop_recording: { sessionId: "s1", status: "failed", endReason: "crashed", outputPath: "rec.mp4", durationSec: 3, error: "ffmpeg exited with code 1:\nline a\n[gdigrab] Could not capture: the device went away" },
      },
      0,
      { gif: false, contactSheet: false },
    );
    expect(r.evidence.warnings.join(" ")).toMatch(/failed at 3 s[\s\S]*Cause: .*device went away/);
  });

  it("clears an earlier run's evidence before it starts, so a failed connect leaves none (#617)", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "sc-stale-"));
    dirs.push(outDir);
    for (const f of ["evidence.json", "evidence.gif", "contact-sheet.png"]) writeFileSync(join(outDir, f), "old");
    mkdirSync(join(outDir, "bug-report"));
    writeFileSync(join(outDir, "bug-report", "report.md"), "old");
    await runRecord(
      { ...recordOpts(["record", "--", "x"]), outDir },
      { out: () => undefined, err: () => undefined },
      {
        connect: async () => {
          throw new Error("no server");
        },
        run: async () => 0,
        now: () => 0,
      },
    ).catch(() => undefined);
    for (const f of ["evidence.json", "evidence.gif", "contact-sheet.png", "bug-report"]) expect(existsSync(join(outDir, f)), f).toBe(false);
  });

  it("still returns the command's code and writes evidence.json when the recording cannot be deleted (#578)", async () => {
    // A folder in the recording's place: deleting it fails as a held file would.
    const held = mkdtempSync(join(tmpdir(), "sc-held-"));
    dirs.push(held);
    const r = await run(
      { start_recording: { sessionId: "s1", outputPath: held }, stop_recording: { sessionId: "s1", status: "stopped", outputPath: held, durationSec: 5 } },
      0,
      { discardOnSuccess: true, gif: false, contactSheet: false },
    );
    expect(r.code).toBe(0);
    expect(r.evidence.exitCode).toBe(0);
    expect(r.err).toMatch(/could not delete/);
  });

  it("removes the recording's sidecars with it when it is discarded on success", async () => {
    const folder = mkdtempSync(join(tmpdir(), "sc-discard-"));
    dirs.push(folder);
    const rec = join(folder, "recording.mp4");
    for (const f of [rec, `${rec}.logs.jsonl`, `${rec}.events.jsonl`, `${rec}.perf.jsonl`]) writeFileSync(f, "x");
    const r = await run(
      { start_recording: { sessionId: "s1", outputPath: rec }, stop_recording: { sessionId: "s1", status: "stopped", outputPath: rec, durationSec: 5 } },
      0,
      { discardOnSuccess: true, gif: false, contactSheet: false },
    );
    expect(r.code).toBe(0);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("passes --events, --perf and --log to start_recording (#355)", async () => {
    const r = await run(
      { start_recording: started, stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 } },
      0,
      { events: true, perf: true, logs: ["app.log"] },
    );
    expect(r.calls.find((c) => c.name === "start_recording")?.args).toMatchObject({ events: true, perf: true, logs: [{ path: "app.log" }] });
    const plain = await run({ start_recording: started, stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 } }, 0);
    expect(plain.calls.find((c) => c.name === "start_recording")?.args).not.toHaveProperty("events");
  });

  it("passes --backend, --quality, --audio and --elements to start_recording (#401)", async () => {
    const stopped = { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 };
    // The parsed flags, minus outDir so run() keeps its temp folder.
    const parsed = (argv: string[]): Partial<RecordOptions> => {
      const { outDir: _outDir, ...rest } = recordOpts(["record", ...argv, "--", "x"]);
      return rest;
    };
    const r = await run({ start_recording: started, stop_recording: stopped }, 0, parsed(["--backend", "ddagrab", "--quality=high", "--audio", "--elements"]));
    expect(r.calls.find((c) => c.name === "start_recording")?.args).toMatchObject({
      backend: "ddagrab",
      quality: "high",
      audio: { source: "system" },
      elements: true,
    });
    const plain = await run({ start_recording: started, stop_recording: stopped }, 0, parsed(["--backend", "auto"]));
    const args = plain.calls.find((c) => c.name === "start_recording")?.args ?? {};
    for (const key of ["backend", "quality", "audio", "elements", "replayBufferSec", "maxDurationSec"]) expect(args).not.toHaveProperty(key);
    expect(plain.calls.some((c) => c.name === "save_replay")).toBe(false);
    expect(plain.evidence).not.toHaveProperty("replaySec");
  });

  describe("--replay (#401)", () => {
    const stopped = { sessionId: "s1", status: "stopped", outputPath: "session.mp4", durationSec: null };
    const saved = { sessionId: "s1", outputPath: "replay.mp4", durationSec: 120 };
    const names = (calls: Array<{ name: string }>) => calls.map((c) => c.name);

    it("starts an uncapped replay buffer and saves it before the artifacts on failure", async () => {
      const r = await run(
        {
          start_recording: started,
          save_replay: saved,
          stop_recording: stopped,
          export_gif: { outputPath: "evidence.gif" },
          contact_sheet: { outputPath: "contact-sheet.png" },
          bug_report: { outputDir: join("out", "bug-report") },
        },
        1,
        { replaySec: 120, bugReport: true },
      );
      expect(r.calls.find((c) => c.name === "start_recording")?.args).toMatchObject({ replayBufferSec: 120, maxDurationSec: 0 });
      expect(names(r.calls)).toEqual(["start_recording", "save_replay", "stop_recording", "export_gif", "contact_sheet", "bug_report"]);
      const save = r.calls.find((c) => c.name === "save_replay")?.args;
      expect(save).toMatchObject({ sessionId: "s1", lastSec: 120, overwrite: true });
      expect(String(save?.output)).toMatch(/recording\.mp4$/);
      // The buffer is discarded by a plain stop; its save is what the artifacts read.
      expect(r.calls.find((c) => c.name === "stop_recording")?.args).toEqual({ sessionId: "s1" });
      expect(r.calls.find((c) => c.name === "export_gif")?.args).toMatchObject({ input: "replay.mp4", start: 90, duration: 30 });
      expect(r.calls.find((c) => c.name === "contact_sheet")?.args).toMatchObject({ input: "replay.mp4" });
      expect(r.calls.find((c) => c.name === "bug_report")?.args).toMatchObject({ input: "replay.mp4" });
      expect(r.evidence).toMatchObject({ recording: "replay.mp4", durationSec: 120, replaySec: 120, status: "stopped", endReason: "stopped", warnings: [] });
    });

    it("saves nothing when the command passes, unless --artifacts always", async () => {
      const pass = await run({ start_recording: started, save_replay: saved, stop_recording: stopped }, 0, { replaySec: 120 });
      expect(names(pass.calls)).toEqual(["start_recording", "stop_recording"]);
      expect(pass.evidence).toMatchObject({ recording: null, durationSec: null, gif: null, replaySec: 120, warnings: [] });

      const always = await run(
        { start_recording: started, save_replay: saved, stop_recording: stopped, export_gif: { outputPath: "g.gif" }, contact_sheet: { outputPath: "c.png" } },
        0,
        { replaySec: 120, artifacts: "always" },
      );
      expect(names(always.calls)).toEqual(["start_recording", "save_replay", "stop_recording", "export_gif", "contact_sheet"]);
      expect(always.evidence).toMatchObject({ recording: "replay.mp4", gif: "g.gif" });
    });

    it("still saves a failing run with --artifacts never, and keeps an explicit cap", async () => {
      const r = await run({ start_recording: started, save_replay: saved, stop_recording: stopped }, 1, { replaySec: 120, artifacts: "never", maxDurationSec: 7200 });
      expect(r.calls.find((c) => c.name === "start_recording")?.args).toMatchObject({ replayBufferSec: 120, maxDurationSec: 7200 });
      expect(names(r.calls)).toEqual(["start_recording", "save_replay", "stop_recording"]);
      expect(r.evidence.recording).toBe("replay.mp4");
    });

    it("warns and makes no artifacts when save_replay fails", async () => {
      const r = await run(
        { start_recording: started, save_replay: new Error("buffer is empty"), stop_recording: stopped, export_gif: { outputPath: "g.gif" } },
        1,
        { replaySec: 120, ocrErrors: true, bugReport: true },
      );
      expect(names(r.calls)).toEqual(["start_recording", "save_replay", "stop_recording"]);
      expect(r.evidence).toMatchObject({ recording: null, gif: null, status: "stopped" });
      expect(r.evidence.warnings.join(" ")).toMatch(/save_replay failed, so there is no recording of this run: .*buffer is empty/);
    });

    it("warns without a misleading time when the buffer's capture crashed", async () => {
      const r = await run(
        { start_recording: started, save_replay: saved, stop_recording: { ...stopped, status: "failed", endReason: "crashed" } },
        1,
        { replaySec: 120, artifacts: "never" },
      );
      expect(r.evidence.warnings.join(" ")).toMatch(/the recording failed before the command finished/);
      expect(r.evidence.warnings.join(" ")).not.toMatch(/at 120 s/);
    });
  });

  it("records endReason stopped and no warning for a normal run", async () => {
    const r = await run(
      { start_recording: started, stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 } },
      0,
    );
    expect(r.code).toBe(0);
    expect(r.evidence).toMatchObject({ status: "stopped", endReason: "stopped", commandSec: 5, warnings: [], errors: null });
  });

  it("warns when the recording hit max_duration before the command ended", async () => {
    const r = await run(
      {
        start_recording: started,
        stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 60, endReason: "max_duration" },
        export_gif: { outputPath: "evidence.gif" },
        contact_sheet: { outputPath: "contact-sheet.png" },
      },
      1,
      { maxDurationSec: 60 },
    );
    expect(r.code).toBe(1);
    expect(r.calls.find((c) => c.name === "start_recording")?.args.maxDurationSec).toBe(60);
    expect(r.evidence.endReason).toBe("max_duration");
    expect(r.evidence.gif).toBe("evidence.gif");
    expect(r.evidence.warnings.join(" ")).toMatch(/max-duration cap at 60 s/);
    expect(r.err).toMatch(/max-duration cap/);
  });

  it("warns when the recording failed", async () => {
    const r = await run(
      {
        start_recording: started,
        stop_recording: { sessionId: "s1", status: "failed", outputPath: "rec.mp4", durationSec: 3, endReason: "crashed" },
      },
      0,
      { artifacts: "never" },
    );
    expect(r.evidence).toMatchObject({ status: "failed", endReason: "crashed" });
    expect(r.evidence.warnings.join(" ")).toMatch(/recording failed at 3 s/);
  });

  it("--bug-report packages a failing run, and only a failing one (#355)", async () => {
    const stopped = { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 40 };
    const r = await run({ start_recording: started, stop_recording: stopped, bug_report: { outputDir: join("out", "bug-report") } }, 2, { bugReport: true, artifacts: "never" });
    const call = r.calls.find((c) => c.name === "bug_report");
    expect(call?.args).toMatchObject({ input: "rec.mp4", actual: "Exited with code 2.", clipSec: 30, overwrite: true });
    expect(String(call?.args.outputDir)).toMatch(/bug-report$/);
    expect(r.evidence.bugReport).toBe(join("out", "bug-report", "report.md"));

    const passing = await run({ start_recording: started, stop_recording: stopped }, 0, { bugReport: true });
    expect(passing.calls.some((c) => c.name === "bug_report")).toBe(false);
    expect(passing.evidence.bugReport).toBeUndefined();

    const noOcr = await run({ start_recording: started, stop_recording: stopped, bug_report: new Error("pass redact: false") }, 1, { bugReport: true, artifacts: "never" });
    expect(noOcr.evidence.bugReport).toBeNull();
    expect(noOcr.evidence.warnings.join(" ")).toMatch(/bug_report failed: .*pass redact: false/);
    expect(recordOpts(["record", "--bug-report", "--", "x"]).bugReport).toBe(true);

    // bug_report takes at most a 600 s clip: a longer --last is clamped, not refused by its schema (#489).
    const long = await run({ start_recording: started, stop_recording: stopped, bug_report: { outputDir: join("out", "bug-report") } }, 1, { bugReport: true, artifacts: "never", lastSec: 900 });
    expect(long.calls.find((c) => c.name === "bug_report")?.args).toMatchObject({ clipSec: 600 });
  });

  it("OCRs the tail of a failing run for error lines with --ocr-errors", async () => {
    const r = await run(
      {
        start_recording: started,
        stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 100 },
        export_gif: { outputPath: "evidence.gif" },
        contact_sheet: { outputPath: "contact-sheet.png" },
        trim: { outputPath: "tail.mp4" },
        find_text: { matches: [{ t: 2, line: "AssertionError: expected 1" }] },
      },
      1,
      { ocrErrors: true },
    );
    expect(r.calls.find((c) => c.name === "trim")?.args).toMatchObject({ input: "rec.mp4", start: 70, duration: 30 });
    expect(r.calls.find((c) => c.name === "find_text")?.args).toMatchObject({ input: "tail.mp4", regex: true });
    expect(r.evidence.errors).toEqual(["AssertionError: expected 1"]);
  });

  /** A recording and its redacted render as real files, since the render
   * replaces the recording. */
  function media(): { rec: string; red: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "sc-cli-media-"));
    dirs.push(dir);
    const rec = join(dir, "rec.mp4");
    const red = join(dir, "redacted.mp4");
    writeFileSync(rec, "raw frames");
    writeFileSync(red, "covered frames");
    return { rec, red, dir };
  }
  const FAKE_TOKEN = "ghp_" + "Q7".repeat(15);

  it("a custom secret pattern adds to the default one everywhere record masks or scans", async () => {
    const custom = "ACME-[0-9]+";
    // OCR'd error lines and the shared scan query cover both kinds.
    expect(errorLines([{ t: 1, line: `Error: ${FAKE_TOKEN} and ACME-1234` }], custom)).toEqual(["Error: [REDACTED] and [REDACTED]"]);
    expect(new RegExp(secretQuery(custom), "i").test(FAKE_TOKEN)).toBe(true);
    expect(new RegExp(secretQuery(custom), "i").test("ACME-77")).toBe(true);
    const stopped = { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 40 };
    const r = await run({ start_recording: started, stop_recording: stopped, bug_report: { outputDir: join("out", "bug-report") } }, 2, { bugReport: true, artifacts: "never", secretPattern: custom });
    expect(r.calls.find((c) => c.name === "bug_report")?.args).toMatchObject({ secretPattern: secretQuery(custom) });
  });

  it("makes nothing more from a recording whose secret scan failed", async () => {
    const { rec } = media();
    const r = await run(
      {
        start_recording: { sessionId: "s1", outputPath: rec },
        stop_recording: { sessionId: "s1", status: "stopped", outputPath: rec, durationSec: 20 },
        find_text: new Error("OCR is not available"),
      },
      1,
      { redactSecrets: true, ocrErrors: true, bugReport: true },
    );
    expect(r.calls.filter((c) => c.name === "find_text")).toHaveLength(1);
    expect(r.calls.some((c) => c.name === "bug_report")).toBe(false);
    expect(r.evidence.errors ?? null).toBeNull();
  });

  it("--redact-secrets replaces the recording with its redacted render and makes the shared files from it (#322)", async () => {
    const { rec, red } = media();
    writeFileSync(`${rec}.logs.jsonl`, JSON.stringify({ t: 1, source: "app.log", line: `auth ${FAKE_TOKEN}` }) + "\n");
    writeFileSync(`${rec}.events.jsonl`, JSON.stringify({ t: 2, type: "focus", app: "a.exe", title: `token ${FAKE_TOKEN}` }) + "\n");
    const regions = [{ x: 10, y: 20, width: 100, height: 12, start: 1, end: 4 }];
    const r = await run(
      {
        start_recording: { sessionId: "s1", outputPath: rec },
        stop_recording: { sessionId: "s1", status: "stopped", outputPath: rec, durationSec: 600 },
        find_text: { matches: [], redactRegions: regions },
        redact_region: { outputPath: red },
        export_gif: { outputPath: "evidence.gif" },
        contact_sheet: { outputPath: "contact-sheet.png" },
      },
      1,
      { redactSecrets: true, secretPattern: "sk-[a-z]+" },
    );
    // A 600 s recording is sampled every 5 s to stay within 120 frames.
    expect(r.calls.find((c) => c.name === "find_text")?.args).toMatchObject({ input: rec, query: secretQuery("sk-[a-z]+"), regex: true, redact: true, scanEverySec: 5 });
    expect(r.calls.find((c) => c.name === "redact_region")?.args).toMatchObject({ input: rec, regions, style: "box" });
    expect(readFileSync(rec, "utf8")).toBe("covered frames");
    expect(existsSync(red)).toBe(false);
    expect(r.calls.find((c) => c.name === "export_gif")?.args).toMatchObject({ input: rec });
    expect(r.calls.find((c) => c.name === "contact_sheet")?.args).toMatchObject({ input: rec });
    expect(r.evidence.recording).toBe(rec);
    expect(r.evidence.redactions).toBe(1);
    // The sidecars in the folder are masked too, with the default pattern
    // as well as the one given.
    for (const kind of ["logs", "events"]) {
      const text = readFileSync(`${rec}.${kind}.jsonl`, "utf8");
      expect(text).not.toContain(FAKE_TOKEN);
      expect(() => JSON.parse(text.trim())).not.toThrow();
    }
  });

  it("--redact-secrets keeps the recording as is when nothing is found, and leaves it out when the scan fails", async () => {
    const clean = media();
    const ok = await run(
      { start_recording: { sessionId: "s1", outputPath: clean.rec }, stop_recording: { sessionId: "s1", status: "stopped", outputPath: clean.rec, durationSec: 5 }, find_text: { redactRegions: [] }, export_gif: { outputPath: "g.gif" }, contact_sheet: { outputPath: "c.png" } },
      1,
      { redactSecrets: true },
    );
    expect(ok.calls.some((c) => c.name === "redact_region")).toBe(false);
    expect(ok.calls.find((c) => c.name === "export_gif")?.args).toMatchObject({ input: clean.rec });
    expect(ok.evidence.redactions).toBe(0);
    expect(readFileSync(clean.rec, "utf8")).toBe("raw frames");
    const bad = media();
    const broken = await run(
      { start_recording: { sessionId: "s1", outputPath: bad.rec }, stop_recording: { sessionId: "s1", status: "stopped", outputPath: bad.rec, durationSec: 5 }, find_text: new Error("no OCR"), export_gif: { outputPath: "g.gif" }, contact_sheet: { outputPath: "c.png" } },
      1,
      { redactSecrets: true },
    );
    expect(broken.calls.some((c) => c.name === "export_gif" || c.name === "contact_sheet")).toBe(false);
    expect(broken.evidence.gif).toBeNull();
    expect(broken.evidence.recording).toBeNull();
    expect(existsSync(bad.rec)).toBe(false);
    expect(broken.evidence.warnings.join(" ")).toMatch(/secret scan failed/);
  });

  it("masks secrets in the command it reports", async () => {
    const r = await run({ start_recording: { sessionId: "s1", outputPath: "rec.mp4" }, stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 } }, 0, {
      command: ["mytest", `--api-key=${FAKE_TOKEN}`, "--name=sk-custommatch"],
      secretPattern: "sk-custom[a-z]+",
    });
    expect(r.evidence.command).toMatch(/^mytest --/);
    expect(r.evidence.command).not.toContain(FAKE_TOKEN);
    expect(r.evidence.command).not.toContain("sk-custommatch");
  });

  it("does not OCR a passing run", async () => {
    const r = await run(
      { start_recording: started, stop_recording: { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", durationSec: 5 } },
      0,
      { ocrErrors: true },
    );
    expect(r.calls.some((c) => c.name === "find_text")).toBe(false);
    expect(r.evidence.errors).toBeNull();
  });

  it("still runs the command when recording does not start", async () => {
    const r = await run({ start_recording: new Error("no ffmpeg") }, 3);
    expect(r.code).toBe(3);
    expect(r.evidence).toMatchObject({ status: null, endReason: null, recording: null });
    expect(r.evidence.warnings[0]).toMatch(/recording did not start/);
  });
});

describe("cliLogLine (#570)", () => {
  it("prints warnings and worse, everything with SCREENCAST_CLI_VERBOSE", async () => {
    const { cliLogLine } = await import("../cli.js");
    expect(cliLogLine("error", "Recording r1 failed", {})).toBe("screencast-mcp [error]: Recording r1 failed\n");
    expect(cliLogLine("warning", { message: "dropped 12 frames", sessionId: "r1" }, {})).toMatch(/\[warning\]: dropped 12 frames/);
    expect(cliLogLine("info", "Saved", {})).toBeNull();
    expect(cliLogLine("info", "Saved", { SCREENCAST_CLI_VERBOSE: "1" })).toMatch(/\[info\]: Saved/);
  });
});
