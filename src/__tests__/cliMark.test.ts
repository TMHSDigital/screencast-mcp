/**
 * #523: record --mark turns matching output lines into live markers, and a
 * failing run's GIF, OCR and bug report centre on the first one.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failureWindow, markRegex, MARK_PRESETS, parseCliArgs, runCommand, runRecord, type Evidence, type RecordOptions, type ToolClient } from "../cli.js";

function recordOpts(argv: string[]): RecordOptions {
  const cmd = parseCliArgs(argv, {});
  if (cmd.kind !== "record") throw new Error(`expected record, got ${cmd.kind}`);
  return cmd.options;
}

describe("--mark options", () => {
  it("takes a preset or a regex, and refuses a bad one or --replay", () => {
    expect(recordOpts(["record", "--mark", "vitest", "--", "x"]).mark).toBe("vitest");
    expect(recordOpts(["record", "--mark=^ERR", "--", "x"]).mark).toBe("^ERR");
    expect(() => parseCliArgs(["record", "--mark", "(", "--", "x"], {})).toThrow(/--mark is not a valid regex/);
    expect(() => parseCliArgs(["record", "--mark", " ", "--", "x"], {})).toThrow(/needs a regex/);
    expect(() => parseCliArgs(["record", "--mark", "jest", "--replay", "60", "--", "x"], {})).toThrow(/--replay cannot be combined with --mark/);
  });

  it("presets match each runner's failure lines, not its passing ones", () => {
    const cases: Record<string, [string[], string[]]> = {
      vitest: [[" FAIL  src/a.test.ts > adds", "   × adds 2ms"], ["   ✓ adds 2ms", " Test Files  1 failed"]],
      jest: [["FAIL src/a.test.js", "  ● adds › one"], ["PASS src/a.test.js", "  ✓ adds (2 ms)"]],
      playwright: [["  ✘  1 [chromium] › a.spec.ts:3:1 › opens", "  1) [chromium] › a.spec.ts:3:1 › opens"], ["  ✓  1 [chromium] › a.spec.ts:3:1 › opens"]],
      mocha: [["  1) adds"], ["    ✔ adds", "  1 failing"]],
    };
    for (const [preset, [hit, miss]] of Object.entries(cases)) {
      const re = markRegex(preset);
      for (const l of hit) expect(re.test(l), `${preset}: ${l}`).toBe(true);
      for (const l of miss) expect(re.test(l), `${preset}: ${l}`).toBe(false);
    }
    expect(Object.keys(MARK_PRESETS).sort()).toEqual(Object.keys(cases).sort());
  });
});

describe("--mark-env", () => {
  it("reads the regex from the named variable, as written, and refuses a clash or an empty one", () => {
    const parse = (argv: string[], env: NodeJS.ProcessEnv) => parseCliArgs(["record", ...argv, "--", "x"], env) as { options: RecordOptions };
    expect(parse(["--mark-env", "SC_MARK"], { SC_MARK: "FAIL|Error & more" }).options.mark).toBe("FAIL|Error & more");
    expect(() => parse(["--mark-env", "SC_MARK", "--mark", "vitest"], { SC_MARK: "x" })).toThrow("not both");
    expect(() => parse(["--mark-env", "SC_MARK"], {})).toThrow("unset or empty");
    expect(() => parse(["--mark-env", "SC_MARK"], { SC_MARK: "(" })).toThrow("--mark-env is not a valid regex");
  });
});

describe("--args-env", () => {
  const parse = (argv: string[], env: NodeJS.ProcessEnv) => parseCliArgs(["record", ...argv, "--", "x"], env) as { options: RecordOptions };

  it("reads options from a JSON array in the named variable, values as written", () => {
    const env = { SC_ARGS: JSON.stringify(["--target", "window:Build & Test", "--secret-pattern", "sk-[a-z]+|ghp_\\w+", "--fps", "20", "--events"]) };
    const o = parse(["--args-env", "SC_ARGS"], env).options;
    expect(o.target).toBe("window:Build & Test");
    expect(o.secretPattern).toBe("sk-[a-z]+|ghp_\\w+");
    expect(o.fps).toBe(20);
    expect(parse(["--fps", "5", "--args-env=SC_ARGS"], env).options.fps).toBe(20);
  });

  it("refuses an unset variable, a value that is not an array of strings, and nesting", () => {
    expect(() => parse(["--args-env", "NOPE"], {})).toThrow("unset or empty");
    expect(() => parse(["--args-env", "A"], { A: "--target full" })).toThrow("not a JSON array of strings");
    expect(() => parse(["--args-env", "A"], { A: "[1]" })).toThrow("not a JSON array of strings");
    expect(() => parse(["--args-env", "A"], { A: JSON.stringify(["--args-env", "A"]) })).toThrow("cannot hold");
    expect(() => parse(["--args-env", "A"], { A: JSON.stringify(["--", "evil"]) })).toThrow("cannot hold");
  });
});

describe("failureWindow", () => {
  it("puts two thirds of the window before the failure, inside the recording", () => {
    expect(failureWindow(300, 40, 30)).toEqual({ start: 20, duration: 30 });
    expect(failureWindow(300, 5, 30)).toEqual({ start: 0, duration: 30 });
    expect(failureWindow(300, 299, 30)).toEqual({ start: 270, duration: 30 });
    expect(failureWindow(12, 6, 30)).toEqual({ start: 0, duration: 12 });
    expect(failureWindow(300, 100, 0)).toEqual({ start: 80, duration: 30 });
  });
});

describe("runRecord with --mark", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  interface RunOpts {
    lines?: string[];
    /** add_marker's answer for the nth call (0-based); a thrown error fails that call. */
    addMarker?: (n: number, label: string) => Record<string, unknown>;
    startFails?: boolean;
    stopDuration?: number | null;
  }
  async function run(exitCode: number, extra: Partial<RecordOptions>, o: RunOpts = {}) {
    const outDir = mkdtempSync(join(tmpdir(), "sc-mark-"));
    dirs.push(outDir);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const markTimes = [40, 90];
    let markCalls = 0;
    const client: ToolClient = {
      async call(name, args) {
        calls.push({ name, args });
        if (name === "start_recording" && o.startFails) throw new Error("no ffmpeg");
        const structured: Record<string, unknown> =
          name === "start_recording"
            ? { sessionId: "s1", outputPath: "rec.mp4" }
            : name === "stop_recording"
              ? { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", ...(o.stopDuration === null ? {} : { durationSec: o.stopDuration ?? 300 }) }
              : name === "add_marker"
                ? o.addMarker
                  ? o.addMarker(markCalls++, String(args.label))
                  : { marker: { t: markTimes.shift(), label: args.label } }
                : name === "bug_report"
                  ? { outputDir: join(outDir, "bug-report") }
                  : { outputPath: join(outDir, `${name}.out`), matches: [] };
        return { isError: false, text: "", structured };
      },
      close: async () => undefined,
    };
    const lines = o.lines ?? ["   ✓ passes", "\x1b[31m   × adds\x1b[39m", "   × second"];
    const errs: string[] = [];
    await runRecord(
      { ...recordOpts(["record", "--", "x"]), outDir, ...extra },
      { out: () => undefined, err: (s: string) => void errs.push(s) },
      {
        connect: async () => client,
        run: async (_cmd, onLine) => {
          for (const l of lines) onLine?.(l);
          return exitCode;
        },
        now: () => 0,
      },
    );
    const evidence = JSON.parse(readFileSync(join(outDir, "evidence.json"), "utf8")) as Evidence;
    return { calls, evidence, errs, arg: (name: string) => calls.find((c) => c.name === name)?.args };
  }

  it("marks each failure line and centres a failing run's evidence on the first", async () => {
    const r = await run(1, { mark: "vitest", lastSec: 30, ocrErrors: true, bugReport: true });
    expect(r.calls.filter((c) => c.name === "add_marker").map((c) => c.args)).toEqual([
      { sessionId: "s1", label: "× adds" },
      { sessionId: "s1", label: "× second" },
    ]);
    expect(r.evidence.marks).toEqual([
      { t: 40, label: "× adds" },
      { t: 90, label: "× second" },
    ]);
    expect(r.evidence.focus).toEqual({ t: 40, label: "× adds", start: 20, duration: 30 });
    expect(r.arg("export_gif")).toMatchObject({ start: 20, duration: 30 });
    expect(r.arg("trim")).toMatchObject({ start: 20, duration: 30 });
    expect(r.arg("bug_report")).toMatchObject({ start: 20, end: 50 });
    expect(r.arg("bug_report")).not.toHaveProperty("clipSec");
  });

  it("caps marks at 50 and labels at 200 characters (#547)", async () => {
    const many = await run(1, { mark: "^FAIL" }, { lines: Array.from({ length: 60 }, (_, i) => `FAIL test ${i}`), addMarker: (n, label) => ({ marker: { t: n, label } }) });
    expect(many.calls.filter((c) => c.name === "add_marker")).toHaveLength(50);
    expect(many.evidence.marks).toHaveLength(50);
    const long = await run(1, { mark: "^FAIL" }, { lines: [`FAIL ${"x".repeat(300)}  `], addMarker: (n, label) => ({ marker: { t: n, label } }) });
    expect((long.arg("add_marker")!.label as string).length).toBe(200);
  });

  it("warns once when every marker fails, keeps the tail, and passes the exit code through (#547)", async () => {
    const r = await run(3, { mark: "vitest", lastSec: 30 }, { addMarker: () => { throw new Error("gone"); } });
    expect(r.errs.filter((e) => e.includes("add_marker failed"))).toHaveLength(1);
    expect(r.evidence.exitCode).toBe(3);
    expect(r.evidence.marks).toEqual([]);
    expect(r.evidence.focus).toBeUndefined();
    expect(r.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
  });

  it("keeps the marks after a first failure, without more warnings (#547)", async () => {
    const r = await run(1, { mark: "vitest" }, { addMarker: (n, label) => { if (n === 0) throw new Error("busy"); return { marker: { t: 90, label } }; } });
    expect(r.errs.filter((e) => e.includes("add_marker failed"))).toHaveLength(1);
    expect(r.evidence.marks).toEqual([{ t: 90, label: "× second" }]);
  });

  it("runs the command without markers when the recording did not start (#547)", async () => {
    const r = await run(1, { mark: "vitest" }, { startFails: true });
    expect(r.calls.some((c) => c.name === "add_marker")).toBe(false);
    expect(r.evidence.exitCode).toBe(1);
  });

  it("falls back to the tail when stop_recording gives no length (#547)", async () => {
    const r = await run(1, { mark: "vitest", lastSec: 30 }, { stopDuration: null });
    expect(r.evidence.focus).toBeUndefined();
  });

  it("masks secrets in a marked line before it becomes a label", async () => {
    const r = await run(1, { mark: "^FAIL" }, { lines: ["FAIL login with token=ghp_abcdefghijklmnop"] });
    const label = String(r.arg("add_marker")!.label);
    expect(label).not.toContain("ghp_abcdefghijklmnop");
    expect(label.startsWith("FAIL login with ")).toBe(true);
    expect(JSON.stringify(r.evidence)).not.toContain("ghp_abcdefghijklmnop");
  });

  it("matches a custom regex after colour codes are stripped (#547)", async () => {
    const r = await run(1, { mark: "^Error:" }, { lines: ["\x1b[31mError:\x1b[39m boom", "fine"] });
    expect(r.calls.filter((c) => c.name === "add_marker").map((c) => c.args.label)).toEqual(["Error: boom"]);
  });

  it("keeps the tail on a passing run, and without --mark reads no output", async () => {
    const pass = await run(0, { mark: "vitest", artifacts: "always" });
    expect(pass.evidence.focus).toBeUndefined();
    expect(pass.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
    const plain = await run(1, {});
    expect(plain.calls.some((c) => c.name === "add_marker")).toBe(false);
    expect(plain.evidence.marks).toBeUndefined();
    expect(plain.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
  });
});

describe("runCommand with a line reader", () => {
  it("passes every output line, colour stripped, and the exit code", async () => {
    const seen: string[] = [];
    const script = "process.stdout.write('one\\n\\x1b[31mtwo\\x1b[39m\\nthr'); process.stderr.write('err line\\n'); setTimeout(() => { process.stdout.write('ee'); process.exit(3); }, 50);";
    const code = await runCommand([process.execPath, "-e", script], (l) => void seen.push(l));
    expect(code).toBe(3);
    expect(seen.sort()).toEqual(["err line", "one", "three", "two"]);
  });
});
