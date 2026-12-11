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

  async function run(
    exitCode: number,
    extra: Partial<RecordOptions>,
    setup: {
      lines?: string[];
      failMarkers?: "all" | "first";
      failStart?: boolean;
      noDuration?: boolean;
    } = {},
  ) {
    const outDir = mkdtempSync(join(tmpdir(), "sc-mark-"));
    dirs.push(outDir);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let markerCalls = 0;
    let hasLineReader = false;
    const client: ToolClient = {
      async call(name, args) {
        calls.push({ name, args });
        if (name === "start_recording" && setup.failStart) throw new Error("start failed");
        if (name === "add_marker") {
          markerCalls++;
          if (setup.failMarkers === "all" || (setup.failMarkers === "first" && markerCalls === 1)) {
            throw new Error("marker failed");
          }
        }
        const structured: Record<string, unknown> =
          name === "start_recording"
            ? { sessionId: "s1", outputPath: "rec.mp4" }
            : name === "stop_recording"
              ? { sessionId: "s1", status: "stopped", outputPath: "rec.mp4", ...(setup.noDuration ? {} : { durationSec: 300 }) }
              : name === "add_marker"
                ? { marker: { t: markerCalls === 1 ? 40 : 90 + (markerCalls - 2), label: args.label } }
                : name === "bug_report"
                  ? { outputDir: join(outDir, "bug-report") }
                  : { outputPath: join(outDir, `${name}.out`), matches: [] };
        return { isError: false, text: "", structured };
      },
      close: async () => undefined,
    };
    const lines = setup.lines ?? ["   ✓ passes", "\x1b[31m   × adds\x1b[39m", "   × second"];
    const code = await runRecord(
      { ...recordOpts(["record", "--", "x"]), outDir, ...extra },
      { out: () => undefined, err: () => undefined },
      {
        connect: async () => client,
        run: async (_cmd, onLine) => {
          hasLineReader = onLine !== undefined;
          for (const l of lines) onLine?.(l);
          return exitCode;
        },
        now: () => 0,
      },
    );
    const evidence = JSON.parse(readFileSync(join(outDir, "evidence.json"), "utf8")) as Evidence;
    return { calls, evidence, code, hasLineReader, arg: (name: string) => calls.find((c) => c.name === name)?.args };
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

  it("keeps the tail on a passing run, and without --mark reads no output", async () => {
    const pass = await run(0, { mark: "vitest", artifacts: "always" });
    expect(pass.evidence.focus).toBeUndefined();
    expect(pass.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
    const plain = await run(1, {});
    expect(plain.calls.some((c) => c.name === "add_marker")).toBe(false);
    expect(plain.evidence.marks).toBeUndefined();
    expect(plain.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
  });

  it("caps markers at fifty matching lines", async () => {
    const r = await run(1, { mark: "Error:" }, { lines: Array.from({ length: 60 }, (_, i) => "Error: " + i) });
    expect(r.calls.filter((c) => c.name === "add_marker")).toHaveLength(50);
    expect(r.evidence.marks).toHaveLength(50);
    expect(r.evidence.marks?.[49]?.label).toBe("Error: 49");
  });

  it("strips ANSI codes and trims and truncates custom-regex labels", async () => {
    const label = "Error: " + "x".repeat(293);
    const r = await run(1, { mark: "Error:" }, { lines: ["   \x1b[31mError:\x1b[0m " + "x".repeat(293) + "   "] });
    expect(r.arg("add_marker")?.label).toBe(label.slice(0, 200));
    expect(r.evidence.marks?.[0]?.label).toBe(label.slice(0, 200));
  });

  it("warns once when all markers fail and falls back to the tail", async () => {
    const r = await run(7, { mark: "vitest" }, { failMarkers: "all" });
    expect(r.calls.filter((c) => c.name === "add_marker")).toHaveLength(2);
    expect(r.evidence.warnings.filter((w) => w.includes("add_marker failed for --mark"))).toHaveLength(1);
    expect(r.evidence.marks).toEqual([]);
    expect(r.evidence.focus).toBeUndefined();
    expect(r.arg("export_gif")).toMatchObject({ start: 270, duration: 30 });
    expect(r.code).toBe(7);
    expect(r.evidence.exitCode).toBe(7);
  });

  it("keeps later successful markers after an initial failure", async () => {
    const r = await run(1, { mark: "Error:" }, { failMarkers: "first", lines: ["Error: first", "Error: second", "Error: third"] });
    expect(r.evidence.warnings.filter((w) => w.includes("add_marker failed for --mark"))).toHaveLength(1);
    expect(r.evidence.marks).toEqual([{ t: 90, label: "Error: second" }, { t: 91, label: "Error: third" }]);
  });

  it("runs without a line reader when recording fails to start", async () => {
    const r = await run(4, { mark: "vitest" }, { failStart: true });
    expect(r.code).toBe(4);
    expect(r.hasLineReader).toBe(false);
    expect(r.calls.some((c) => c.name === "add_marker")).toBe(false);
    expect(r.evidence.marks).toEqual([]);
  });

  it("does not focus or set clip bounds when duration is unavailable", async () => {
    const r = await run(1, { mark: "vitest" }, { noDuration: true });
    expect(r.evidence.marks).toHaveLength(2);
    expect(r.evidence.durationSec).toBeNull();
    expect(r.evidence.focus).toBeUndefined();
    expect(r.arg("export_gif")).toBeDefined();
    expect(r.arg("export_gif")).not.toHaveProperty("start");
    expect(r.arg("export_gif")).not.toHaveProperty("duration");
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
