/**
 * `record` calls its tools through `mustCall(client, name, { ... })` with
 * untyped arguments and reads untyped results, and its other tests give it a
 * fake client, so nothing there checks the names against the real tools
 * (#501). Here every call a recording fake sees is held to the input schema
 * the server lists for that tool, and every result field `record` reads to
 * the tool's output schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseCliArgs, runRecord, type RecordOptions, type ToolClient } from "../cli.js";

const home = mkdtempSync(join(tmpdir(), "sc-record-schemas-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { createServer } = await import("../server.js");

type Json = Record<string, unknown>;
interface Listed {
  input: { properties?: Record<string, Json>; required?: string[] };
  output?: { properties?: Record<string, Json> };
}

/** Whether `value` fits a property's JSON schema, as far as its type, enum
 * and bounds go. Enough to catch a misspelt or mistyped argument; it is not
 * a full validator. */
function fits(value: unknown, schema: Json): boolean {
  const variants = (schema.anyOf ?? schema.oneOf) as Json[] | undefined;
  if (variants) return variants.some((v) => fits(value, v));
  if (schema.enum) return (schema.enum as unknown[]).includes(value);
  if (schema.const !== undefined) return value === schema.const;
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : schema.type ? [schema.type as string] : [];
  if (types.length === 0) return true;
  return types.some((t) => {
    if (t === "array") return Array.isArray(value) && (!schema.items || value.every((v) => fits(v, schema.items as Json)));
    if (t === "object") return !!value && typeof value === "object" && !Array.isArray(value);
    if (t === "integer" || t === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || (t === "integer" && !Number.isInteger(value))) return false;
      if (typeof schema.minimum === "number" && value < schema.minimum) return false;
      if (typeof schema.maximum === "number" && value > schema.maximum) return false;
      if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
      return true;
    }
    if (t === "null") return value === null;
    return typeof value === t;
  });
}

describe("record's tool calls match the tools' schemas (#501)", () => {
  const tools = new Map<string, Listed>();
  const dirs: string[] = [];

  beforeAll(async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ toolsets: "all" }).connect(a);
    const client = new Client({ name: "record-schemas", version: "0" });
    await client.connect(b);
    for (const t of (await client.listTools()).tools) tools.set(t.name, { input: t.inputSchema as Listed["input"], output: t.outputSchema as Listed["output"] });
    await client.close();
  }, 30_000); // the first connect imports every tool module, slow under a loaded full run
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** Run `record` against a fake that answers every tool, and note each call
   * and each result field that was read. */
  async function run(extra: Partial<RecordOptions>, exitCode: number) {
    const outDir = mkdtempSync(join(tmpdir(), "sc-cli-schemas-"));
    dirs.push(outDir);
    const calls: Array<{ name: string; args: Json }> = [];
    const reads: Array<{ name: string; field: string }> = [];
    const answers: Record<string, Json> = {
      start_recording: { sessionId: "s1", status: "recording", backend: "gdigrab", outputPath: join(outDir, "rec.mp4") },
      stop_recording: { sessionId: "s1", status: "stopped", outputPath: join(outDir, "rec.mp4"), durationSec: 120 },
      save_replay: { sessionId: "s1", outputPath: join(outDir, "recording.mp4"), durationSec: 20 },
      find_text: { matchCount: 1, matches: [], redactRegions: [{ x: 10, y: 20, width: 30, height: 12 }] },
      pipeline: { outputPath: join(outDir, ".redacted.mp4"), processes: 1, steps: ["redact"], secretsFound: 1 },
      trim: { outputPath: join(outDir, ".ocr-tail.mp4") },
      export_gif: { outputPath: join(outDir, "evidence.gif") },
      contact_sheet: { outputPath: join(outDir, "contact-sheet.png") },
      bug_report: { outputDir: join(outDir, "bug-report") },
    };
    const client: ToolClient = {
      async call(name, args) {
        calls.push({ name, args });
        // The redacted render replaces the recording, so it has to exist.
        if (name === "pipeline") writeFileSync(join(outDir, ".redacted.mp4"), "");
        const answer = answers[name];
        if (!answer) return { isError: true, text: `the fake has no answer for ${name}`, structured: undefined };
        const structured = new Proxy(answer, {
          get(target, field) {
            // `then` is the await in mustCall asking whether this is a promise.
            if (typeof field === "string" && field !== "then") reads.push({ name, field });
            return Reflect.get(target, field);
          },
        });
        return { isError: false, text: "", structured };
      },
      close: async () => undefined,
    };
    const cmd = parseCliArgs(["record", "--", "x"], {});
    if (cmd.kind !== "record") throw new Error("expected record");
    const err: string[] = [];
    let t = 1000;
    await runRecord(
      { ...cmd.options, outDir, ...extra },
      { out: () => undefined, err: (s) => void err.push(s) },
      { connect: async () => client, run: async () => exitCode, now: () => (t += 5000) },
    );
    return { calls, reads, err: err.join("") };
  }

  it("covers all nine tools (redaction through pipeline, #576), with arguments their input schemas accept and results their output schemas declare", async () => {
    const full = await run({ gif: true, contactSheet: true, ocrErrors: true, redactSecrets: true, bugReport: true, lastSec: 30, events: true, perf: true, logs: ["app.log"], audio: true }, 1);
    const replay = await run({ replaySec: 20, artifacts: "always", gif: false, contactSheet: false, ocrErrors: false, redactSecrets: false }, 0);
    const calls = [...full.calls, ...replay.calls];
    const reads = [...full.reads, ...replay.reads];

    expect([...new Set(calls.map((c) => c.name))].sort()).toEqual(
      ["bug_report", "contact_sheet", "export_gif", "find_text", "pipeline", "save_replay", "start_recording", "stop_recording", "trim"],
    );
    // A call the fake could not answer would show here as a warning.
    expect(full.err + replay.err).not.toMatch(/the fake has no answer/);

    const problems: string[] = [];
    for (const { name, args } of calls) {
      const schema = tools.get(name)?.input;
      if (!schema) {
        problems.push(`${name}: no such tool`);
        continue;
      }
      const given = Object.entries(args).filter(([, v]) => v !== undefined);
      for (const [key, value] of given) {
        const prop = schema.properties?.[key];
        if (!prop) problems.push(`${name}: no argument "${key}"`);
        else if (!fits(value, prop)) problems.push(`${name}.${key}: ${JSON.stringify(value)} does not fit ${JSON.stringify(prop).slice(0, 160)}`);
      }
      for (const key of schema.required ?? []) if (!given.some(([k]) => k === key)) problems.push(`${name}: required "${key}" is missing`);
    }
    expect(problems).toEqual([]);

    const undeclared = new Set<string>();
    for (const { name, field } of reads) {
      const declared = tools.get(name)?.output?.properties;
      if (declared && !(field in declared)) undeclared.add(`${name}.${field}`);
    }
    expect([...undeclared].sort()).toEqual([]);
  });
});
