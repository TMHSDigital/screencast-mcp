/**
 * The headless command line (#179): the same tool handlers the MCP server
 * exposes, driven in-process through an in-memory MCP client, so a CI job can
 * record a desktop-app test run without an MCP client.
 *
 *   screencast-mcp record [options] -- <command...>
 *   screencast-mcp record [options] --command-env <NAME>
 *   screencast-mcp call <tool> [json | @file.json]
 *   screencast-mcp setup [options]
 *
 * With no arguments (or anything else) the binary stays the stdio MCP server;
 * index.ts only hands over when the first argument is a subcommand here.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { sidecarPath } from "./utils/sidecars.js";
import { dirname, join, resolve } from "node:path";
import { recordingSidecars } from "./utils/recordingFiles.js";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { whenClientRoots } from "./utils/paths.js";

import { createServer } from "./server.js";
import { MAX_CLIP_SEC, MAX_ERROR_LINES } from "./utils/bugReport.js";
import { DEFAULT_ERROR_PATTERN } from "./utils/secrets.js";
import { defaultSetupDeps, runSetup } from "./setup.js";
import { errorMessage } from "./utils/errors.js";
import { packageVersion } from "./utils/packageRoot.js";
import { MCP_APP_MIME, MCP_APPS_EXTENSION, PLAYER_URI } from "./utils/player.js";
import { startReviewServer, type ToolResult as McpToolResult } from "./review.js";
import { mustCall, type ToolClient, type ToolInfo } from "./utils/toolClient.js";
import { systemProgram } from "./utils/programs.js";
import { parseJsonText } from "./utils/jsonText.js";
import { envFlagOn } from "./utils/envFlag.js";

export { mustCall, type ToolClient, type ToolInfo, type ToolResult } from "./utils/toolClient.js";

const VERSION = packageVersion();

export * from "./cli/args.js";
export * from "./cli/command.js";
import { CliUsageError, markRegex, parseCliArgs, USAGE, type CliCommand, type RecordOptions } from "./cli/args.js";
import { commandLine, displayCommand, maskSidecar, maskText, secretQuery } from "./cli/command.js";

/** Where the GIF starts and how long it runs: the last `lastSec` seconds of a
 * recording `durationSec` long, or all of it. */
export function tailWindow(durationSec: number | null, lastSec: number): { start?: number; duration?: number } {
  if (!lastSec || durationSec === null || durationSec <= lastSec) return {};
  return { start: Math.round((durationSec - lastSec) * 1000) / 1000, duration: lastSec };
}

/** The window around a failure at `t` (#523): `lastSec` long (30 s when 0),
 * two thirds of it before `t`, kept inside the recording. */
export function failureWindow(durationSec: number, t: number, lastSec: number): { start: number; duration: number } {
  const span = Math.min(lastSec > 0 ? lastSec : 30, durationSec);
  const start = Math.min(Math.max(0, t - (span * 2) / 3), Math.max(0, durationSec - span));
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { start: r(start), duration: r(Math.min(span, durationSec - start)) };
}

/** Most output lines --mark turns into markers in one run. */
const MAX_MARKS = 50;

/** Colour and cursor codes, stripped before --mark matches a line. */
// eslint-disable-next-line no-control-regex -- ESC starts the codes being stripped.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** OCR'd error lines from find_text matches: the latest first, each line
 * once, secrets masked, at most MAX_ERROR_LINES (#268). */
export function errorLines(matches: ReadonlyArray<{ line?: unknown; text?: unknown; t?: unknown }>, pattern?: string): string[] {
  const sorted = [...matches].sort((a, b) => (Number(b.t) || 0) - (Number(a.t) || 0));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const m of sorted) {
    const line = String(m.line ?? m.text ?? "").trim();
    const key = line.toLowerCase().replace(/\s+/g, " ");
    if (!line || seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
    if (lines.length >= MAX_ERROR_LINES) break;
  }
  return lines.map((l) => maskText(l, pattern));
}

/** Parses `call` arguments: inline JSON, `@path` to a JSON file, or none. */
export function parseToolArgs(raw: string | undefined, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {};
  let text = raw;
  if (raw.startsWith("@")) {
    // A missing or unreadable file is the caller's mistake: a usage error (exit 2), not a crash (#622).
    try {
      text = readFile(raw.slice(1));
    } catch (err) {
      throw new CliUsageError(`Could not read the tool arguments from ${raw.slice(1)}: ${errorMessage(err)}`);
    }
  }
  let value: unknown;
  try {
    value = parseJsonText(text);
  } catch (err) {
    throw new CliUsageError(`Tool arguments are not valid JSON: ${errorMessage(err)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliUsageError("Tool arguments must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

/** The CLI runs edits on whole recordings in-process: the SDK's 60 s request
 * default would cancel them (#555). A long cap, reset by the job's progress
 * (an onprogress handler makes the client send a progress token); the
 * server's own job timeout still stops a stuck ffmpeg. */
export const CLI_CALL_OPTIONS = { timeout: 6 * 3600_000, resetTimeoutOnProgress: true, onprogress: () => {} };

/** The server, in this process, behind an in-memory MCP client (#599): what
 * record, call and review all connect through. `roots` confines its file
 * access like a client's; `apps` declares MCP Apps (the review player). */
export async function inProcessClient(o: { name: string; roots?: string[]; apps?: boolean }): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // Every toolset: SCREENCAST_TOOLSETS trims what an agent sees, not the CLI.
  await createServer({ toolsets: "all" }).connect(serverSide);
  const client = new Client(
    { name: o.name, version: VERSION },
    {
      capabilities: {
        ...(o.roots ? { roots: { listChanged: false } } : {}),
        ...(o.apps ? { experimental: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } : {}),
      },
    },
  );
  // The server reports capture crashes, dropped frames and ffmpeg warnings
  // as log messages; without a handler the SDK drops them (#570).
  client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
    const line = cliLogLine(n.params.level, n.params.data);
    if (line) process.stderr.write(line);
  });
  const roots = o.roots;
  if (roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((d) => ({ uri: pathToFileURL(d).href })) }));
  await client.connect(clientSide);
  // The server asks for the roots once connected; wait until it has them.
  if (roots) await whenClientRoots(5_000);
  return client;
}

/** The server and an in-memory client connected to it: the tool handlers run
 * in this process, exactly as an MCP client would call them. */
export async function connect(): Promise<ToolClient> {
  const client = await inProcessClient({ name: "screencast-mcp-cli" });
  return {
    async call(name, args) {
      const res = await client.callTool({ name, arguments: args }, undefined, CLI_CALL_OPTIONS);
      const text = (res.content as Array<{ type: string; text?: string }>)
        .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type} omitted]`))
        .join("\n");
      return {
        isError: res.isError === true,
        text,
        structured: res.structuredContent as Record<string, unknown> | undefined,
      };
    },
    async list() {
      return (await client.listTools()).tools as ToolInfo[];
    },
    close: () => client.close(),
  };
}

const LOG_RANK: Record<string, number> = { debug: 0, info: 1, notice: 2, warning: 3, error: 4, critical: 5, alert: 6, emergency: 7 };

/** A server log message as the CLI prints it on stderr: warnings and worse,
 * or every level with SCREENCAST_CLI_VERBOSE=1; null when it is below that
 * (#570). Pure but for the environment. */
export function cliLogLine(level: string, data: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  const verbose = envFlagOn(env.SCREENCAST_CLI_VERBOSE);
  if (!verbose && (LOG_RANK[level] ?? 0) < LOG_RANK.warning!) return null;
  const message =
    typeof data === "string" ? data : data && typeof data === "object" && "message" in data ? String((data as { message: unknown }).message) : JSON.stringify(data);
  return `screencast-mcp [${level}]: ${message}\n`;
}

/** The first sentence or line of a description, for one-line listings. Pure. */
export function firstSentence(text: string | undefined, max = 110): string {
  const line = (text ?? "").trim().split(/\n/)[0] ?? "";
  // A full stop before a capital or the end; not "e.g." or "0.5 s".
  const end = line.search(/\.(\s+[A-Z`(]|$)/);
  const s = end >= 0 ? line.slice(0, end + 1) : line;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A JSON-schema property's type, briefly: string, number, a|b for an enum,
 * array of T, or the alternatives of an anyOf. Pure. */
export function schemaType(p: Record<string, unknown>): string {
  if (Array.isArray(p.enum)) return p.enum.map(String).join("|");
  if (Array.isArray(p.anyOf)) return [...new Set((p.anyOf as Record<string, unknown>[]).map(schemaType))].join(" or ");
  if (p.type === "array") return p.items && typeof p.items === "object" ? `array of ${schemaType(p.items as Record<string, unknown>)}` : "array";
  if (Array.isArray(p.type)) return p.type.join(" or ");
  return typeof p.type === "string" ? p.type : "any";
}

/** `tools`: one line per tool. Pure. */
export function formatToolList(tools: readonly ToolInfo[]): string {
  const width = Math.max(0, ...tools.map((t) => t.name.length));
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => `${t.name.padEnd(width)}  ${firstSentence(t.description)}`)
    .join("\n");
}

/** `call <tool> --help`: the tool's description and its arguments, required
 * ones first. Pure. */
export function formatToolHelp(tool: ToolInfo): string {
  const props = Object.entries(tool.inputSchema.properties ?? {});
  const required = new Set(tool.inputSchema.required ?? []);
  props.sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
  const rows = props.map(([name, p]) => [`${name}${required.has(name) ? " (required)" : ""}`, schemaType(p), firstSentence(p.description as string | undefined, 90)]);
  const w0 = Math.max(0, ...rows.map((r) => r[0]!.length));
  const w1 = Math.min(28, Math.max(0, ...rows.map((r) => r[1]!.length)));
  const lines = rows.map(([a, b, c]) => `  ${a!.padEnd(w0)}  ${b!.padEnd(w1)}  ${c}`.trimEnd());
  return [`${tool.name}: ${firstSentence(tool.description, 300)}`, "", props.length ? "Arguments:" : "No arguments.", ...lines, "", `Call it: screencast-mcp call ${tool.name} '{...}'`].join("\n");
}

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

const defaultIo: CliIo = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

/** Runs the command and resolves with its exit code; SIGINT/SIGTERM are
 * passed on so the recording is still stopped cleanly. */
export function runCommand(command: readonly string[], onLine?: (line: string) => void): Promise<number> {
  return new Promise((resolveExit) => {
    // Output is piped only when --mark reads it (#523): it is still echoed,
    // and FORCE_COLOR keeps most runners colouring a pipe like a terminal.
    const child = onLine
      ? spawn(commandLine(command), { shell: true, stdio: ["inherit", "pipe", "pipe"], env: { FORCE_COLOR: "1", ...process.env } })
      : spawn(commandLine(command), { shell: true, stdio: "inherit" });
    if (onLine) {
      for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
        let rest = "";
        from?.setEncoding("utf8");
        from?.on("data", (chunk: string) => {
          to.write(chunk);
          const lines = (rest + chunk).split(/\r?\n|\r/);
          rest = lines.pop() ?? "";
          for (const l of lines) onLine(l.replace(ANSI, ""));
        });
        from?.on("end", () => {
          if (rest) onLine(rest.replace(ANSI, ""));
        });
      }
    }
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    const onInt = forward("SIGINT");
    const onTerm = forward("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    const done = (code: number) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      resolveExit(code);
    };
    child.on("error", (err) => {
      process.stderr.write(`screencast-mcp: could not run the command: ${err.message}\n`);
      done(127);
    });
    child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}

/** What record writes to <out>/evidence.json. */
export interface Evidence {
  command: string;
  exitCode: number;
  target: string;
  recording: string | null;
  durationSec: number | null;
  /** How long the command ran, wall clock. */
  commandSec: number;
  /** The recording session's final status: stopped | failed | ... (null
   * when no recording ran). */
  status: string | null;
  /** Why the recording ended: "stopped" when record stopped it after the
   * command; max_duration, crashed, or window_closed when it ended first
   * and the evidence does not cover the end of the run (#257). */
  endReason: string | null;
  gif: string | null;
  contactSheet: string | null;
  /** OCR'd error lines from the end of a failing run (--ocr-errors), else null. */
  errors: string[] | null;
  /** With --redact-secrets: secret regions covered in the recording, the GIF and the contact sheet. */
  redactions?: number;
  /** With --bug-report on a failing run: the package's report.md. */
  bugReport?: string | null;
  /** With --replay: the rolling buffer's length in seconds. recording is then
   * the saved end of the run (null when it was not saved). */
  replaySec?: number;
  /** With --mark: the matched output lines, on the video clock (#523). */
  marks?: Array<{ t: number; label: string }>;
  /** With --mark on a failing run: the window the GIF, OCR and bug report
   * cover, around the first mark. */
  focus?: { t: number; label: string; start: number; duration: number };
  warnings: string[];
}

/** The last lines of a capture's error, kept short for a warning (#570).
 * Pure. */
export function captureCause(error: string, lines = 4): string {
  return error.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join(" | ").slice(0, 600);
}

/** The warning for a recording that did not last until the command ended
 * (#257), or null when it did. */
export function earlyEndWarning(status: string | null, endReason: string | null, durationSec: number | null): string | null {
  if (status === null) return null;
  const at = durationSec === null ? "" : ` at ${durationSec} s`;
  const tail = "so the GIF and contact sheet show the end of the recording, not the end of the run.";
  if (endReason === "max_duration") {
    return `the recording hit its max-duration cap${at} before the command finished, ${tail} Raise --max-duration (0 = no cap).`;
  }
  if (status === "failed" || endReason === "crashed") {
    return `the recording failed${at} before the command finished (endReason ${endReason ?? "unknown"}), ${tail}`;
  }
  if (endReason === "window_closed") {
    return `the recorded window closed${at} before the command finished, ${tail}`;
  }
  if (endReason !== null && endReason !== "stopped") {
    return `the recording ended early${at} (endReason ${endReason}), ${tail}`;
  }
  return null;
}

export interface RecordDeps {
  connect: () => Promise<ToolClient>;
  run: (command: readonly string[], onLine?: (line: string) => void) => Promise<number>;
  now: () => number;
}

const defaultRecordDeps: RecordDeps = { connect, run: runCommand, now: () => Date.now() };

/** What every phase of a record run shares (#599). */
interface RecordRun {
  opts: RecordOptions;
  outDir: string;
  evidence: Evidence;
  client: ToolClient;
  warn: (msg: string) => void;
}

/** Run `fn`; a throw becomes a warning that names `what` (#599). */
async function soft<T>(warn: (msg: string) => void, what: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    warn(`${what}: ${errorMessage(err)}`);
    return undefined;
  }
}

export async function runRecord(opts: RecordOptions, io: CliIo = defaultIo, deps: RecordDeps = defaultRecordDeps): Promise<number> {
  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true });
  // What an earlier run left here would be read, and uploaded, as this run's (#617).
  for (const stale of ["evidence.json", "evidence.gif", "contact-sheet.png", "bug-report"]) {
    rmSync(join(outDir, stale), { recursive: true, force: true });
  }
  const evidence: Evidence = {
    // The command can carry a token; evidence.json, the bug report title and
    // the Action's summary and PR comment all show this.
    command: maskText(displayCommand(opts.command), opts.secretPattern),
    exitCode: 0,
    target: opts.target,
    recording: null,
    durationSec: null,
    commandSec: 0,
    status: null,
    endReason: null,
    gif: null,
    contactSheet: null,
    errors: null,
    ...(opts.replaySec !== undefined ? { replaySec: opts.replaySec } : {}),
    warnings: [],
  };
  // Set once the command starts: from then on evidence.json is always written.
  let ran = false;
  const warn = (msg: string) => {
    evidence.warnings.push(msg);
    io.err(`screencast-mcp: ${msg}\n`);
  };

  const client = await deps.connect();
  const run: RecordRun = { opts, outDir, evidence, client, warn };
  try {
    const sessionId = await startCapture(run, io);
    ran = true;
    const marks = await runWithMarks(run, sessionId, deps);
    const failed = evidence.exitCode !== 0;
    await finishCapture(run, sessionId, failed);

    const first = marks[0];
    if (failed && first && evidence.durationSec !== null && evidence.durationSec > 0) {
      evidence.focus = { ...first, ...failureWindow(evidence.durationSec, first.t, opts.lastSec) };
    }
    const window = evidence.focus ? { start: evidence.focus.start, duration: evidence.focus.duration } : tailWindow(evidence.durationSec, opts.lastSec);
    const kept = !(!failed && opts.discardOnSuccess);
    const scanFailed = kept ? await redactEvidence(run) : false;
    if (opts.artifacts === "always" || (opts.artifacts === "failure" && failed)) await makeArtifacts(run, window, scanFailed);
    if (failed && !scanFailed) await packageFailure(run, window);
    if (scanFailed || (!failed && opts.discardOnSuccess)) tidyRecording(run, scanFailed);
  } finally {
    await client.close();
    // Written whatever went wrong above, so the exit code and what was made
    // are never lost to a late error (#578).
    if (ran) writeFileSync(join(outDir, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  }

  io.err(
    `screencast-mcp: command exited ${evidence.exitCode}; evidence in ${outDir}` +
      (evidence.gif ? ` (gif: ${evidence.gif})` : "") +
      "\n",
  );
  return evidence.exitCode;
}

/** Start the capture; null (with a warning) when it could not start, since
 * no evidence is better than a blocked test run. */
async function startCapture({ opts, outDir, client, warn }: RecordRun, io: CliIo): Promise<string | null> {
  const started = await soft(warn, "recording did not start, running the command without it", () =>
    mustCall(client, "start_recording", {
      target: opts.target,
      fps: opts.fps,
      output: join(outDir, "recording.mp4"),
      overwrite: true,
      // A replay buffer's disk use is bounded, so it runs uncapped unless a cap was asked for (#401).
      ...(opts.replaySec !== undefined
        ? { replayBufferSec: opts.replaySec, maxDurationSec: opts.maxDurationSec ?? 0 }
        : opts.maxDurationSec !== undefined
          ? { maxDurationSec: opts.maxDurationSec }
          : {}),
      ...(opts.backend ? { backend: opts.backend } : {}),
      ...(opts.quality ? { quality: opts.quality } : {}),
      ...(opts.audio ? { audio: { source: "system" } } : {}),
      ...(opts.elements ? { elements: true } : {}),
      ...(opts.events ? { events: true } : {}),
      ...(opts.perf ? { perf: true } : {}),
      ...(opts.logs?.length ? { logs: opts.logs.map((path) => ({ path })) } : {}),
    }),
  );
  if (!started) return null;
  io.err(`screencast-mcp: recording ${opts.target} to ${String(started.outputPath)}\n`);
  return String(started.sessionId);
}

/** Run the command; with --mark (#523) each matching output line becomes a
 * live marker, stamped by the server on the recording's own clock, the
 * calls one at a time. Returns the marks. */
async function runWithMarks({ opts, evidence, client, warn }: RecordRun, sessionId: string | null, deps: RecordDeps): Promise<Array<{ t: number; label: string }>> {
  const marks: Array<{ t: number; label: string }> = [];
  let marking: Promise<void> = Promise.resolve();
  let matched = 0;
  let markFailed = false;
  const re = opts.mark !== undefined && sessionId ? markRegex(opts.mark) : null;
  const onLine = re
    ? (raw: string) => {
        const line = raw.replace(ANSI, "");
        if (matched >= MAX_MARKS || !re.test(line)) return;
        matched++;
        // Masked like the OCR'd error lines: the label lands in the recording's
        // markers and in evidence.json, which are shared.
        const label = maskText(line.trim(), opts.secretPattern).slice(0, 200);
        marking = marking.then(async () => {
          try {
            const added = await mustCall(client, "add_marker", { sessionId, label });
            const t = (added.marker as { t?: unknown } | undefined)?.t;
            if (typeof t === "number") marks.push({ t, label });
          } catch (err) {
            // Once: a server that refuses one marker refuses them all (#547).
            if (!markFailed) warn(`add_marker failed for --mark: ${errorMessage(err)}`);
            markFailed = true;
          }
        });
      }
    : undefined;
  const began = deps.now();
  evidence.exitCode = await deps.run(opts.command, onLine);
  evidence.commandSec = Math.round(deps.now() - began) / 1000;
  await marking;
  if (opts.mark !== undefined) evidence.marks = marks;
  return marks;
}

/** Save a replay buffer's clip when it is wanted, then stop the capture and
 * note how it ended. */
async function finishCapture({ opts, outDir, evidence, client, warn }: RecordRun, sessionId: string | null, failed: boolean): Promise<void> {
  if (!sessionId) return;
  const replay = opts.replaySec !== undefined;
  if (replay && (failed || opts.artifacts === "always")) {
    // Saved while the buffer still runs, so the clip reaches the moment the
    // command ended; stop_recording below then discards the buffer (#401).
    const saved = await soft(warn, "save_replay failed, so there is no recording of this run", () =>
      mustCall(client, "save_replay", { sessionId, lastSec: opts.replaySec, output: join(outDir, "recording.mp4"), overwrite: true }),
    );
    if (saved) {
      evidence.recording = String(saved.outputPath);
      evidence.durationSec = typeof saved.durationSec === "number" ? saved.durationSec : null;
    }
  }
  const stopped = await soft(warn, "stop_recording failed", () => mustCall(client, "stop_recording", { sessionId }));
  if (!stopped) return;
  if (!replay) {
    evidence.recording = String(stopped.outputPath);
    evidence.durationSec = typeof stopped.durationSec === "number" ? stopped.durationSec : null;
  }
  evidence.status = typeof stopped.status === "string" ? stopped.status : null;
  // stop_recording reports endReason only for a session that had
  // already ended; one it stopped itself ended because we stopped it.
  evidence.endReason = typeof stopped.endReason === "string" ? stopped.endReason : evidence.status === "stopped" ? "stopped" : null;
  // A saved buffer's length is not when the capture ended, so no "at N s".
  const early = earlyEndWarning(evidence.status, evidence.endReason, replay ? null : evidence.durationSec);
  // The capture's own reason, so CI says why and not only "crashed" (#570).
  const cause = typeof stopped.error === "string" && stopped.error.trim() ? ` Cause: ${maskText(captureCause(stopped.error), opts.secretPattern)}` : "";
  if (early) warn(`${early}${cause}`);
}

/** --redact-secrets covers everything in the evidence folder (#322): the
 * recording is replaced by its redacted render and the log and event
 * sidecars are masked, so no unredacted copy is left to upload. Returns true
 * when the scan failed (the recording is then removed, nothing made from it). */
async function redactEvidence({ opts, outDir, evidence, client, warn }: RecordRun): Promise<boolean> {
  const recording = evidence.recording;
  if (!recording || !opts.redactSecrets) return false;
  let scanFailed = false;
  try {
    const redacted = await redactCopy(client, recording, evidence.durationSec, opts.secretPattern, outDir, warn);
    evidence.redactions = redacted?.regions ?? 0;
    if (redacted) renameSync(redacted.path, recording);
  } catch (err) {
    warn(`secret scan failed, so the recording, GIF and contact sheet are left out: ${errorMessage(err)}`);
    scanFailed = true;
  }
  for (const kind of ["logs.jsonl", "events.jsonl"] as const) maskSidecar(sidecarPath(recording, kind), opts.secretPattern, warn);
  return scanFailed;
}

/** The GIF and contact sheet, unless a failed scan left the recording unredacted. */
async function makeArtifacts({ opts, outDir, evidence, client, warn }: RecordRun, window: { start?: number; duration?: number }, scanFailed: boolean): Promise<void> {
  const input = evidence.recording;
  if (!input || scanFailed) return;
  if (opts.gif) {
    const gif = await soft(warn, "export_gif failed", () =>
      mustCall(client, "export_gif", { input, ...window, output: join(outDir, "evidence.gif"), overwrite: true }),
    );
    if (gif) evidence.gif = String(gif.outputPath);
  }
  if (opts.contactSheet) {
    const sheet = await soft(warn, "contact_sheet failed", () =>
      mustCall(client, "contact_sheet", { input, output: join(outDir, "contact-sheet.png"), overwrite: true, returnImage: false }),
    );
    if (sheet) evidence.contactSheet = String(sheet.outputPath);
  }
}

/** On a failing run: the OCR'd error lines and the redacted repro package (#355). */
async function packageFailure({ opts, outDir, evidence, client, warn }: RecordRun, window: { start?: number; duration?: number }): Promise<void> {
  const recording = evidence.recording;
  if (!recording) return;
  if (opts.ocrErrors) evidence.errors = await ocrErrors(client, recording, window, outDir, warn, opts.secretPattern);
  if (!opts.bugReport) return;
  // bug_report refuses to package media it could not scan for secrets, so a
  // missing OCR is a warning.
  evidence.bugReport = null;
  const pkg = await soft(warn, "bug_report failed", () =>
    mustCall(client, "bug_report", {
      input: recording,
      title: `${evidence.command} failed`,
      actual: `Exited with code ${evidence.exitCode}.`,
      // bug_report's clip is at most MAX_CLIP_SEC; a longer --last would
      // fail its schema and lose the package (#489).
      ...(evidence.focus
        ? { start: evidence.focus.start, end: Math.round((evidence.focus.start + Math.min(evidence.focus.duration, MAX_CLIP_SEC)) * 1000) / 1000 }
        : { clipSec: opts.lastSec > 0 ? Math.min(opts.lastSec, MAX_CLIP_SEC) : undefined }),
      outputDir: join(outDir, "bug-report"),
      overwrite: true,
      secretPattern: secretQuery(opts.secretPattern),
    }),
  );
  if (pkg) evidence.bugReport = join(String(pkg.outputDir), "report.md");
}

/** Remove the recording: unredacted after a failed scan, or discarded on
 * success (with its sidecars). */
function tidyRecording({ outDir, evidence, warn }: RecordRun, scanFailed: boolean): void {
  const recording = evidence.recording;
  if (!recording) return;
  try {
    // A scanner can hold the fresh mp4 for a moment (EBUSY/EPERM).
    rmSync(recording, { force: true, maxRetries: 5, retryDelay: 200 });
    if (!scanFailed) {
      // Discarded on success: its log, event and perf sidecars go too.
      const side = recordingSidecars(recording, readdirSync(dirname(recording)), outDir);
      for (const f of [...side.files, ...side.dirs]) rmSync(f, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    evidence.recording = null;
  } catch (err) {
    warn(`could not delete ${recording}${scanFailed ? " (not redacted)" : ""}: ${errorMessage(err)}`);
  }
}

/** Most frames the secret scan reads, spread over the recording. */

/**
 * A copy of the recording with on-screen secrets blurred (#322), for the GIF
 * and contact sheet: the pipeline's redact step scans it for the secret
 * pattern (whole lines, as bug_report does) and boxes each while it shows.
 * Returns null when nothing was found (the original is used) and throws the
 * scan's failure, so evidence is never shared unredacted by mistake.
 */
async function redactCopy(
  client: ToolClient,
  recording: string,
  durationSec: number | null,
  pattern: string | undefined,
  outDir: string,
  warn: (msg: string) => void,
): Promise<{ path: string; regions: number } | null> {
  // The pipeline's redact step: the same scan, density and boxes as
  // bug_report and pipeline { redact { secrets } } (#576).
  void durationSec;
  const output = join(outDir, ".redacted.mp4");
  const out = await mustCall(client, "pipeline", {
    input: recording,
    // Solid boxes: the redacted render replaces the recording, and a blur
    // can sometimes be read back.
    steps: [{ op: "redact", secrets: pattern ? secretQuery(pattern) : true, style: "box" }],
    output,
    overwrite: true,
  });
  const found = typeof out.secretsFound === "number" ? out.secretsFound : 0;
  if (found === 0) {
    rmSync(output, { force: true });
    return null;
  }
  warn(`covered ${found} on-screen secret region(s) in the recording and the shared files`);
  return { path: String(out.outputPath), regions: found };
}

/** OCR the same window the GIF covers for error lines (the tail, or around
 * the first --mark): find_text scans a whole video, so it is cut first. */
async function ocrErrors(
  client: ToolClient,
  recording: string,
  window: { start?: number; duration?: number },
  outDir: string,
  warn: (msg: string) => void,
  secretPattern?: string,
): Promise<string[] | null> {
  let input = recording;
  let tail: string | null = null;
  try {
    if (window.start !== undefined) {
      const cut = await mustCall(client, "trim", {
        input: recording,
        start: window.start,
        duration: window.duration,
        output: join(outDir, ".ocr-tail.mp4"),
        overwrite: true,
      });
      tail = String(cut.outputPath);
      input = tail;
    }
    const found = await mustCall(client, "find_text", {
      input,
      scanEverySec: 1,
      maxFrames: 30,
      query: DEFAULT_ERROR_PATTERN,
      regex: true,
      returnImage: false,
    });
    const matches = Array.isArray(found.matches) ? (found.matches as Array<Record<string, unknown>>) : [];
    return errorLines(matches, secretPattern);
  } catch (err) {
    warn(`OCR of error lines failed: ${errorMessage(err)}`);
    return null;
  } finally {
    if (tail) rmSync(tail, { force: true });
  }
}

/** `tools` and `call <tool> --help` (#495): read from tools/list, so they
 * match what an MCP client sees with every toolset loaded. */
async function listTools(tool: string | null, io: CliIo): Promise<number> {
  const client = await connect();
  try {
    const tools = (await client.list?.()) ?? [];
    if (tool === null) {
      io.out(`${formatToolList(tools)}\n`);
      return 0;
    }
    const found = tools.find((t) => t.name === tool);
    if (!found) {
      io.err(`screencast-mcp: no tool named ${tool}; screencast-mcp tools lists them.\n`);
      return 2;
    }
    io.out(`${formatToolHelp(found)}\n`);
    return 0;
  } finally {
    await client.close();
  }
}

/** `doctor` (#495): the problems, or that none were found; exit 1 when the
 * report is not ok, so a CI job can gate on "this runner can record". */
export async function runDoctor(client: ToolClient, json: boolean, io: CliIo): Promise<number> {
  const res = await client.call("doctor", {});
  if (res.isError) {
    io.err(`${res.text}\n`);
    return 1;
  }
  const report = res.structured ?? {};
  const ok = report.ok === true;
  if (json) io.out(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const problems = Array.isArray(report.problems) ? report.problems.map(String) : [];
    io.out(ok ? "doctor: no problems found.\n" : `doctor: ${problems.length} problem(s):\n${problems.map((p) => `- ${p}`).join("\n")}\n`);
  }
  return ok ? 0 : 1;
}

async function call(tool: string, rawArgs: string | undefined, io: CliIo): Promise<number> {
  const args = parseToolArgs(rawArgs);
  const client = await connect();
  try {
    const res = await client.call(tool, args);
    if (res.isError) {
      io.err(`${res.text}\n`);
      return 1;
    }
    io.out((res.structured ? JSON.stringify(res.structured, null, 2) : res.text) + "\n");
    return 0;
  } finally {
    await client.close();
  }
}

/** Open a URL in the default browser, without a shell. */
function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? [systemProgram("rundll32"), ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd as string, args as string[], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // The link is printed too.
  }
}

/** The review command's in-process client: Apps-capable, with the
 * recording's folder and this folder as its roots, connected once the
 * server has read them. Exported for tests. */
export async function connectReviewClient(target: string): Promise<{ client: Client; asSession: boolean }> {
  // A path, or a session id when no file by that name exists.
  const asSession = /^rec-/.test(target) && !existsSync(target);
  // The page relays tool calls, so they are confined like any client's: to
  // the recording's folder and this folder (SCREENCAST_HOME always counts).
  const roots = [...new Set([process.cwd(), ...(asSession ? [] : [dirname(resolve(target))])])];
  const client = await inProcessClient({ name: "screencast-mcp-review", roots, apps: true });
  return { client, asSession };
}

/**
 * The review player in a browser (#467), for clients without MCP Apps: the
 * server runs here as an Apps-capable client, and src/review.ts serves the
 * player on 127.0.0.1 and relays its calls. Ends when the page closes, then
 * prints what the player shared (notes, the export) for the agent.
 */
async function runReview(target: string, open: boolean, io: CliIo): Promise<number> {
  const { client, asSession } = await connectReviewClient(target);
  try {
    const toolInput = asSession ? { sessionId: target } : { input: resolve(target) };
    const result = (await client.callTool({ name: "review_recording", arguments: toolInput }, undefined, CLI_CALL_OPTIONS)) as McpToolResult;
    if (result.isError) {
      io.err(`screencast-mcp: ${(result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ")}\n`);
      return 1;
    }
    const resource = await client.readResource({ uri: PLAYER_URI });
    const playerHtml = (resource.contents[0] as { text?: string } | undefined)?.text;
    if (!playerHtml) throw new Error("The player resource is empty.");
    let shared: { text: string; structured?: unknown } | null = null;
    const server = await startReviewServer({
      callTool: async (name, args) => (await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 })) as McpToolResult,
      playerHtml,
      toolInput,
      toolResult: result,
      onContext: (c) => (shared = c),
    });
    const stop = () => server.close();
    process.once("SIGINT", stop);
    io.out(`Review player: ${server.url}\nIt runs on this computer only (127.0.0.1). Close the tab, or press Ctrl+C, when you are done.\n`);
    if (open) openInBrowser(server.url);
    const why = await server.closed;
    process.off("SIGINT", stop);
    if (why === "never opened") io.err("The review page was not opened within 10 minutes.\n");
    const last = shared as { text: string } | null;
    if (last && last.text) io.out(`\nWhat the review shared, for your agent:\n${last.text}\n`);
    return 0;
  } finally {
    await client.close();
  }
}

/** Runs a CLI invocation and resolves with the process exit code. */
export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  let command: CliCommand;
  try {
    command = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      io.err(`screencast-mcp: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  switch (command.kind) {
    case "help":
      io.out(USAGE);
      return 0;
    case "version":
      io.out(`${VERSION}\n`);
      return 0;
    case "record":
      return runRecord(command.options, io);
    case "setup":
      return runSetup(command.options, defaultSetupDeps({ connect, io }));
    case "tools":
      return listTools(null, io);
    case "tool-help":
      return listTools(command.tool, io);
    case "review":
      return runReview(command.target, command.open, io);
    case "doctor": {
      const client = await connect();
      try {
        return await runDoctor(client, command.json, io);
      } finally {
        await client.close();
      }
    }
    case "call":
      try {
        return await call(command.tool, command.args, io);
      } catch (err) {
        if (err instanceof CliUsageError) {
          io.err(`screencast-mcp: ${err.message}\n`);
          return 2;
        }
        throw err;
      }
  }
}
