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
import { getClientRoots } from "./utils/paths.js";

import { createServer } from "./server.js";
import { MAX_RECORDING_CAP_SEC } from "./utils/targets.js";
import { MAX_REPLAY_SEC, MIN_REPLAY_SEC } from "./utils/replay.js";
import { MAX_CLIP_SEC, MAX_ERROR_LINES } from "./utils/bugReport.js";
import { DEFAULT_ERROR_PATTERN, DEFAULT_SECRET_PATTERN, maskSecrets } from "./utils/secrets.js";
import { defaultSetupDeps, parseSetupArgs, runSetup, SETUP_USAGE, type SetupOptions } from "./setup.js";
import { errorMessage } from "./utils/errors.js";
import { packageVersion } from "./utils/packageRoot.js";
import { QUALITIES } from "./utils/encode.js";
import { CAPTURE_BACKENDS } from "./utils/startPlan.js";
import { MCP_APP_MIME, MCP_APPS_EXTENSION, PLAYER_URI } from "./utils/player.js";
import { startReviewServer, type ToolResult as McpToolResult } from "./review.js";
import { mustCall, type ToolClient, type ToolInfo } from "./utils/toolClient.js";
import { systemProgram } from "./utils/programs.js";
import { parseJsonText } from "./utils/jsonText.js";
import { envFlagOn } from "./utils/envFlag.js";

export { mustCall, type ToolClient, type ToolInfo, type ToolResult } from "./utils/toolClient.js";

const VERSION = packageVersion();

/** When record makes the GIF and contact sheet: only after a failing
 * command (the default), after every run, or never. */
export const ARTIFACT_POLICIES = ["failure", "always", "never"] as const;
export type ArtifactPolicy = (typeof ARTIFACT_POLICIES)[number];

/** --backend values: auto leaves the choice to start_recording. Listed in
 * the order the usage and errors show; the type check below keeps them the
 * same set as start_recording's CAPTURE_BACKENDS (#481). */
export const RECORD_BACKENDS = ["auto", "gdigrab", "ddagrab", "wgc"] as const;
type SameSet<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _backendsMatch: SameSet<Exclude<(typeof RECORD_BACKENDS)[number], "auto">, (typeof CAPTURE_BACKENDS)[number]> = true;
void _backendsMatch;
export type RecordBackend = (typeof RECORD_BACKENDS)[number];

/** --quality values: start_recording's encoder presets. */
export const RECORD_QUALITIES = QUALITIES;
export type RecordQuality = (typeof RECORD_QUALITIES)[number];

export interface RecordOptions {
  target: string;
  fps: number;
  /** Folder for recording.mp4, the evidence files, and evidence.json. */
  outDir: string;
  artifacts: ArtifactPolicy;
  /** The GIF covers the last this-many seconds (0 = the whole recording). */
  lastSec: number;
  gif: boolean;
  contactSheet: boolean;
  /** Delete recording.mp4 when the command succeeds. */
  discardOnSuccess: boolean;
  /** OCR the end of a failing run for error lines (Windows OCR). */
  ocrErrors: boolean;
  /** Blur on-screen secrets in the GIF and contact sheet (#322): OCR the
   * recording for this pattern and redact matches before making them. */
  redactSecrets: boolean;
  secretPattern?: string;
  maxDurationSec?: number;
  /** Keep only a rolling buffer of the last this-many seconds instead of the
   * whole run, and save it to recording.mp4 when the command fails, or always
   * with --artifacts always (#401). */
  replaySec?: number;
  /** Also record what the machine plays (start_recording audio: system). */
  audio?: boolean;
  /** Name the UI element each click hits in the event log (implies events). */
  elements?: boolean;
  /** Capture backend; unset (auto) lets start_recording choose. */
  backend?: Exclude<RecordBackend, "auto">;
  /** Encoder preset; unset is start_recording's default. */
  quality?: RecordQuality;
  /** Also log input events, follow app logs, and sample CPU/memory onto the
   * recording's clock (#355): the sidecars bug_report and index_recording read. */
  events?: boolean;
  perf?: boolean;
  logs?: string[];
  /** On failure, package the recording with bug_report into <out>/bug-report/ (#355). */
  bugReport?: boolean;
  /** A regex or preset name (#523): the command's output lines it matches
   * become markers, and a failing run's GIF, OCR and bug_report centre on
   * the first one instead of the tail. */
  mark?: string;
  /** The command to run, as given after `--` (or the one --command-env names). */
  command: string[];
}

export type CliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "record"; options: RecordOptions }
  | { kind: "call"; tool: string; args: string | undefined }
  | { kind: "tool-help"; tool: string }
  | { kind: "review"; target: string; open: boolean }
  | { kind: "tools" }
  | { kind: "doctor"; json: boolean }
  | { kind: "setup"; options: SetupOptions };

/** A command line the CLI cannot run; the message says what to fix. */
export class CliUsageError extends Error {}

const SUBCOMMANDS = new Set(["record", "call", "review", "tools", "doctor", "setup", "help", "--help", "-h", "--version", "-v"]);

/** Whether these arguments are a CLI invocation rather than a server start. */
export function isCliInvocation(argv: readonly string[]): boolean {
  return argv.length > 0 && SUBCOMMANDS.has(argv[0] ?? "");
}

/** What a record flag sets: the options, or the command's env var name. */
interface RecordState {
  options: RecordOptions;
  commandEnv?: string;
  markEnv?: string;
}

/**
 * Every record flag in one place (#481): the parser, the usage text and the
 * Action's flag list all read it. `arg` names a flag's value (none for an
 * on/off flag); `help` is its usage text, a line per entry; `actionInput` is
 * the action.yml input that passes it.
 */
export interface RecordFlag {
  flag: string;
  arg?: string;
  help: readonly string[];
  actionInput?: string;
  set: (state: RecordState, value: string, flag: string) => void;
}

const on = (key: "audio" | "elements" | "discardOnSuccess" | "redactSecrets" | "ocrErrors" | "events" | "perf" | "bugReport") =>
  (s: RecordState) => {
    s.options[key] = true;
  };

/** --mark presets (#523): the lines each runner's default reporter prints for
 * a failing test, matched after colour codes are stripped. */
export const MARK_PRESETS: Readonly<Record<string, string>> = {
  vitest: String.raw`^\s*(FAIL\s|×\s)`,
  jest: String.raw`^\s*(FAIL\s|●\s)`,
  playwright: String.raw`^\s*(✘|\d+\) \[)`,
  mocha: String.raw`^\s*\d+\) \S`,
};

/** The regex --mark names: a preset, else the text itself. */
export function markRegex(value: string, flag = "--mark"): RegExp {
  const source = MARK_PRESETS[value.toLowerCase()] ?? value;
  if (source.trim() === "") throw new CliUsageError(`${flag} needs a regex or one of: ${Object.keys(MARK_PRESETS).join(", ")}.`);
  try {
    return new RegExp(source);
  } catch (err) {
    throw new CliUsageError(`${flag} is not a valid regex: ${errorMessage(err)}`);
  }
}

export const RECORD_FLAGS: readonly RecordFlag[] = [
  {
    flag: "--target",
    arg: "<target>",
    help: ["full | monitor:<i> | window:<title> | window:exe=<app.exe> |", "window:hwnd=<n> | region:x,y,w,h (default full)"],
    actionInput: "target",
    set: (s, v) => (s.options.target = v),
  },
  { flag: "--fps", arg: "<n>", help: ["capture frame rate, 1-120 (default 15)"], actionInput: "fps", set: (s, v, f) => (s.options.fps = number(v, f, 1, 120, true)) },
  { flag: "--out", arg: "<dir>", help: ["output folder (default screencast-evidence)"], actionInput: "output-dir", set: (s, v) => (s.options.outDir = v) },
  {
    flag: "--artifacts",
    arg: "<when>",
    help: ["make the GIF and contact sheet on: failure | always | never (default failure)"],
    actionInput: "artifacts",
    set: (s, v, f) => (s.options.artifacts = oneOf(v, f, ARTIFACT_POLICIES)),
  },
  {
    flag: "--last",
    arg: "<sec>",
    help: ["the GIF covers the last <sec> seconds; 0 = all (default 30)"],
    actionInput: "last-seconds",
    set: (s, v, f) => (s.options.lastSec = number(v, f, 0)),
  },
  { flag: "--no-gif", help: ["skip the GIF"], set: (s) => (s.options.gif = false) },
  { flag: "--no-contact-sheet", help: ["skip the contact sheet"], set: (s) => (s.options.contactSheet = false) },
  { flag: "--discard-on-success", help: ["delete the recording when the command exits 0"], actionInput: "discard-on-success", set: on("discardOnSuccess") },
  { flag: "--ocr-errors", help: ["on failure, OCR the last <sec> seconds for error lines (Windows OCR)"], actionInput: "ocr-errors", set: on("ocrErrors") },
  {
    flag: "--redact-secrets",
    help: ["OCR the recording and cover on-screen secrets (API keys, tokens,", "password: values) in it and in the GIF and contact sheet, and mask", "the log and event sidecars (Windows OCR)"],
    actionInput: "redact-secrets",
    set: on("redactSecrets"),
  },
  {
    flag: "--secret-pattern",
    arg: "<re>",
    help: ["a regex to cover along with the default secrets (with --redact-secrets, and in masked text)"],
    actionInput: "secret-pattern",
    set: (s, v) => (s.options.secretPattern = v),
  },
  {
    flag: "--max-duration",
    arg: "<sec>",
    help: [`stop recording after <sec> seconds, an integer 0-${MAX_RECORDING_CAP_SEC}`, "(0 = no cap; default SCREENCAST_MAX_RECORDING_SEC, else 3600)"],
    actionInput: "max-duration",
    // The same bounds start_recording enforces, so a bad value fails here
    // instead of leaving the run unrecorded (#257).
    set: (s, v, f) => (s.options.maxDurationSec = number(v, f, 0, MAX_RECORDING_CAP_SEC, true)),
  },
  {
    flag: "--replay",
    arg: "<sec>",
    help: [
      `keep only the last <sec> seconds (an integer ${MIN_REPLAY_SEC}-${MAX_REPLAY_SEC}, at least`,
      "--last) in a rolling buffer with no cap, and save them to",
      "recording.mp4 when the command fails (or on every run with",
      "--artifacts always): bounded disk for long runs. Needs backend",
      "gdigrab or ddagrab, not wgc; not with --perf or --log",
    ],
    actionInput: "replay-seconds",
    // start_recording's replayBufferSec bounds, for the same reason.
    set: (s, v, f) => (s.options.replaySec = number(v, f, MIN_REPLAY_SEC, MAX_REPLAY_SEC, true)),
  },
  {
    flag: "--backend",
    arg: "<name>",
    help: ["auto | gdigrab | ddagrab | wgc (default auto: wgc for a window,", "else gdigrab)"],
    actionInput: "backend",
    set: (s, v, f) => {
      const b = oneOf(v, f, RECORD_BACKENDS);
      if (b === "auto") delete s.options.backend;
      else s.options.backend = b;
    },
  },
  {
    flag: "--quality",
    arg: "<preset>",
    help: ["encoder preset: draft | standard | high (default standard)"],
    actionInput: "quality",
    set: (s, v, f) => (s.options.quality = oneOf(v, f, RECORD_QUALITIES)),
  },
  { flag: "--audio", help: ["also record what the machine plays (needs a loopback device)"], actionInput: "audio", set: on("audio") },
  {
    flag: "--elements",
    help: ["name the UI element each click hits in recording.mp4.events.jsonl", "(implies --events)"],
    actionInput: "elements",
    set: on("elements"),
  },
  { flag: "--events", help: ["also log clicks, scrolls and typing bursts to recording.mp4.events.jsonl"], actionInput: "events", set: on("events") },
  { flag: "--perf", help: ["also sample CPU and memory to recording.mp4.perf.jsonl"], actionInput: "perf", set: on("perf") },
  {
    flag: "--log",
    arg: "<path>",
    help: ["follow an app log into recording.mp4.logs.jsonl (repeatable)"],
    actionInput: "logs",
    set: (s, v) => (s.options.logs = [...(s.options.logs ?? []), v]),
  },
  {
    flag: "--bug-report",
    help: [
      "on failure, write a redacted bug_report package (clip, GIF, steps,",
      "errors, report.md) to <out>/bug-report/; its clip is the",
      `last <sec> of --last, at most ${MAX_CLIP_SEC}`,
    ],
    actionInput: "bug-report",
    set: on("bugReport"),
  },
  {
    flag: "--mark",
    arg: "<re|preset>",
    help: [
      `mark the command's output lines that match <re> (or a preset: ${Object.keys(MARK_PRESETS).join(", ")});`,
      "on failure the GIF, OCR and bug report centre on the first one",
    ],
    set: (s, v, f) => {
      markRegex(v, f);
      s.options.mark = v;
    },
  },
  {
    flag: "--mark-env",
    arg: "<NAME>",
    help: ["--mark's regex from environment variable NAME, so | and & in it", "survive any shell"],
    actionInput: "mark",
    set: (s, v) => (s.markEnv = v),
  },
  {
    flag: "--args-env",
    arg: "<NAME>",
    help: ["more record options as a JSON array of strings in environment", "variable NAME, so no shell reads their values"],
    // Expanded before the other options are read (expandArgsEnv).
    set: () => {},
  },
  {
    flag: "--command-env",
    arg: "<NAME>",
    help: ["run the command line in environment variable NAME instead of", "the arguments after --, so quotes and & survive any shell"],
    actionInput: "command",
    set: (s, v) => (s.commandEnv = v),
  },
];

/** The "record options" block of the usage text, from RECORD_FLAGS. */
const RECORD_FLAG_BY_NAME = new Map(RECORD_FLAGS.map((f) => [f.flag, f]));

function recordFlagsUsage(): string {
  return RECORD_FLAGS.map((f) => {
    const head = `  ${f.flag}${f.arg ? ` ${f.arg}` : ""}`;
    const [first, ...rest] = f.help;
    return [`${head.padEnd(26)}${first}`, ...rest.map((l) => `${" ".repeat(26)}${l}`)].join("\n");
  }).join("\n");
}

export const USAGE = `screencast-mcp: an MCP server for Windows screen recording.

Usage:
  screencast-mcp                          run the MCP server over stdio (default)
  screencast-mcp record [options] -- <command...>
                                          record the screen while <command> runs
  screencast-mcp record [options] --command-env <NAME>
                                          the same, running the command in env var NAME
  screencast-mcp call <tool> [json|@file] call one tool and print its result
                                          (not start_recording: use record)
  screencast-mcp call <tool> --help       list the tool's arguments
  screencast-mcp review <video|session>   open the review player in your browser (127.0.0.1 only);
                                          --no-open prints the link instead
  screencast-mcp tools                    list the tools, one line each
  screencast-mcp doctor [--json]          check this machine; exits 1 on a problem
  screencast-mcp setup [options]          check this machine and wire up MCP clients
  screencast-mcp --version | --help

record options:
${recordFlagsUsage()}

record exits with the command's exit code and writes <out>/evidence.json.

${SETUP_USAGE}`;

function takeValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value === "--") throw new CliUsageError(`${flag} needs a value.`);
  return value;
}

function number(value: string, flag: string, min: number, max = Infinity, integer = false): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    const range = max === Infinity ? `>= ${min}` : `${min}-${max}`;
    throw new CliUsageError(`${flag} must be ${integer ? "an integer" : "a number"} ${range}, got "${value}".`);
  }
  return n;
}

function oneOf<T extends string>(value: string, flag: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliUsageError(`${flag} must be ${allowed.slice(0, -1).join(", ")}, or ${allowed[allowed.length - 1]}, got "${value}".`);
  }
  return value as T;
}

/** Options with each `--args-env NAME` replaced by the JSON array of strings in
 * that environment variable, in place. The Action passes its inputs this way,
 * since npx on Windows is a batch file and cmd.exe reads | & ^ < > in
 * arguments. */
export function expandArgsEnv(flags: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const raw = flags[i] ?? "";
    if (raw !== "--args-env" && !raw.startsWith("--args-env=")) {
      out.push(raw);
      continue;
    }
    const name = raw === "--args-env" ? takeValue(flags, i++, "--args-env") : raw.slice("--args-env=".length);
    const text = env[name];
    if (text === undefined || text.trim() === "") throw new CliUsageError(`--args-env ${name}: the environment variable is unset or empty.`);
    let list: unknown;
    try {
      list = JSON.parse(text);
    } catch {
      throw new CliUsageError(`--args-env ${name}: not a JSON array of strings.`);
    }
    if (!Array.isArray(list) || !list.every((v) => typeof v === "string")) {
      throw new CliUsageError(`--args-env ${name}: not a JSON array of strings.`);
    }
    if (list.some((v) => v === "--" || v === "--args-env" || v.startsWith("--args-env="))) {
      throw new CliUsageError(`--args-env ${name}: the list cannot hold -- or another --args-env.`);
    }
    out.push(...list);
  }
  return out;
}

function parseRecord(argv: readonly string[], env: NodeJS.ProcessEnv): RecordOptions {
  const dash = argv.indexOf("--");
  const options: RecordOptions = {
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
    command: dash === -1 ? [] : argv.slice(dash + 1),
  };
  const state: RecordState = { options };
  const flags = expandArgsEnv(dash === -1 ? argv : argv.slice(0, dash), env);
  for (let i = 0; i < flags.length; i++) {
    const raw = flags[i] ?? "";
    // --flag=value is the same as --flag value.
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const value = (): string => {
      if (inline !== undefined) return inline;
      const v = takeValue(flags, i, flag);
      i++;
      return v;
    };
    const def = RECORD_FLAG_BY_NAME.get(flag);
    if (!def) throw new CliUsageError(`Unknown record option "${raw}". Run screencast-mcp --help.`);
    if (!def.arg && inline !== undefined) {
      // An on/off switch given a value (--discard-on-success=false, #584):
      // honour it instead of always turning the switch on.
      const v = inline.trim().toLowerCase();
      if (["false", "0", "no", "off"].includes(v)) continue;
      if (!["true", "1", "yes", "on", ""].includes(v)) throw new CliUsageError(`${flag} is a switch: give it no value, or true or false (got "${inline}").`);
    }
    def.set(state, def.arg ? value() : "", flag);
  }
  if (state.markEnv !== undefined) {
    if (options.mark !== undefined) throw new CliUsageError("Give the mark either with --mark or with --mark-env, not both.");
    const re = env[state.markEnv];
    if (re === undefined || re.trim() === "") throw new CliUsageError(`--mark-env ${state.markEnv}: the environment variable is unset or empty.`);
    markRegex(re, "--mark-env");
    options.mark = re;
  }
  if (options.replaySec !== undefined) {
    // Checked after the loop, so the flags can come in any order.
    if (options.replaySec < options.lastSec) {
      throw new CliUsageError(
        `--replay (${options.replaySec}) must be at least --last (${options.lastSec}): the GIF cannot cover more than the buffer keeps. Raise --replay or lower --last.`,
      );
    }
    if (options.backend === "wgc") {
      throw new CliUsageError("--replay needs --backend gdigrab or ddagrab (or auto), not wgc.");
    }
    if (options.mark !== undefined) {
      throw new CliUsageError("--replay cannot be combined with --mark: the saved buffer's clock does not start with the run.");
    }
    if (options.perf || options.logs?.length) {
      throw new CliUsageError("--replay cannot be combined with --perf or --log: start_recording keeps no perf or log sidecars for a replay buffer.");
    }
  }
  const { commandEnv } = state;
  if (commandEnv !== undefined) {
    if (options.command.length > 0) {
      throw new CliUsageError("Give the command either after -- or with --command-env, not both.");
    }
    const line = env[commandEnv];
    if (line === undefined || line.trim() === "") {
      throw new CliUsageError(`--command-env ${commandEnv}: the environment variable is unset or empty.`);
    }
    // One argument: run as written by the shell, quotes and & included.
    options.command = [line];
  } else if (options.command.length === 0) {
    throw new CliUsageError("record needs a command after -- (or --command-env NAME), e.g. screencast-mcp record -- npm test");
  }
  return options;
}

/** Parses the CLI arguments (process.argv without node and the script). */
export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliCommand {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "help":
    case "--help":
    case "-h":
      return { kind: "help" };
    case "--version":
    case "-v":
      return { kind: "version" };
    case "record":
      if (rest[0] === "--help" || rest[0] === "-h") return { kind: "help" };
      return { kind: "record", options: parseRecord(rest, env) };
    case "call": {
      const [tool, args, extra] = rest;
      if (!tool || tool.startsWith("-")) throw new CliUsageError("call needs a tool name, e.g. screencast-mcp call doctor");
      if ((args === "--help" || args === "-h") && extra === undefined) return { kind: "tool-help", tool };
      if (extra !== undefined) throw new CliUsageError("call takes one JSON argument; quote it as a single string.");
      // `call` runs one tool and exits. A capture started that way would go
      // on with no owner: nothing left to stop and finalize it (#447).
      if (tool === "start_recording") {
        throw new CliUsageError(
          "call cannot run start_recording: the command exits when the tool returns, and the capture would keep running with nothing to stop it. " +
            "Use `screencast-mcp record -- <command>` to record while a command runs, or start_recording from an MCP client.",
        );
      }
      return { kind: "call", tool, args };
    }
    case "review": {
      const open = !rest.includes("--no-open");
      const targets = rest.filter((a) => a !== "--no-open");
      if (targets.length !== 1 || targets[0]!.startsWith("-")) throw new CliUsageError("review needs one video path or session id, e.g. screencast-mcp review rec.mp4");
      return { kind: "review", target: targets[0]!, open };
    }
    case "tools":
      if (rest.length > 0) throw new CliUsageError("tools takes no arguments.");
      return { kind: "tools" };
    case "doctor": {
      const unknown = rest.filter((a) => a !== "--json");
      if (unknown.length > 0) throw new CliUsageError(`doctor takes only --json, not ${unknown[0]}.`);
      return { kind: "doctor", json: rest.length > 0 };
    }
    case "setup": {
      if (rest[0] === "--help" || rest[0] === "-h") return { kind: "help" };
      try {
        return { kind: "setup", options: parseSetupArgs(rest) };
      } catch (err) {
        throw new CliUsageError(errorMessage(err));
      }
    }
    default:
      throw new CliUsageError(`Unknown command "${sub ?? ""}". Run screencast-mcp --help.`);
  }
}

// cmd.exe metacharacters, escaped with ^ (the set cross-spawn uses).
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
// Windows batch shims re-parse their arguments (%*), so they need a second
// round of ^ escaping; .exe targets must not get one.
const BATCH_SHIM = /(\.(cmd|bat)$)|^(npm|npx|pnpm|yarn|corepack)$/i;

/** One argument quoted for the MSVC runtime (CommandLineToArgvW rules):
 * backslashes before a quote and at the end are doubled, quotes escaped. */
function msvcQuote(arg: string): string {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

const NEEDS_QUOTES = /[\s"&|<>^()!;'`$*?%,[\]]/;

/** The command after `--` as one shell line for `spawn(..., { shell: true })`.
 * A single argument is used as written (so `-- "npm test && npm run e2e"` and
 * --command-env lines work). Several are joined, quoting each that needs it:
 * on Windows for cmd.exe (MSVC quoting, then ^ on every cmd metacharacter so
 * cmd's own quote state never matters, twice for npm/npx/.cmd shims, #257),
 * elsewhere for sh with single quotes. */
export function commandLine(command: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (command.length === 1) return command[0] ?? "";
  if (platform !== "win32") {
    return command.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
  }
  const batch = BATCH_SHIM.test(command[0] ?? "");
  return command
    .map((a, i) => {
      if (i === 0) {
        // cmd.exe /s strips only the outer quotes node adds, so a quoted
        // program path keeps its spaces; ^-escaping the quote instead would
        // stop it opening a quoted run and cmd would split at the first space.
        return a !== "" && NEEDS_QUOTES.test(a) ? msvcQuote(a) : a;
      }
      if (!NEEDS_QUOTES.test(a) && a !== "") return a;
      let q = msvcQuote(a).replace(CMD_META, "^$1");
      if (batch) q = q.replace(CMD_META, "^$1");
      return q;
    })
    .join(" ");
}

/** One pattern for a scan or mask that takes a single regex: the default
 * secrets plus the caller's own, never the caller's alone. */
export function secretQuery(pattern?: string): string {
  return pattern ? `(?:${DEFAULT_SECRET_PATTERN})|(?:${pattern})` : DEFAULT_SECRET_PATTERN;
}

/** Text with secrets masked: the default pattern, and a --secret-pattern too
 * when one is given. */
export function maskText(text: string, pattern?: string): string {
  const once = maskSecrets([text], DEFAULT_SECRET_PATTERN)[0] ?? text;
  return pattern ? (maskSecrets([once], pattern)[0] ?? once) : once;
}

/** Mask every string in a JSON Lines sidecar in place; a line that is not
 * JSON is masked as text. Missing files are skipped. */
function maskSidecar(path: string, pattern: string | undefined, warn: (msg: string) => void): void {
  if (!existsSync(path)) return;
  const maskValue = (v: unknown): unknown =>
    typeof v === "string" ? maskText(v, pattern) : Array.isArray(v) ? v.map(maskValue) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskValue(x)])) : v;
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/);
    const out = lines.map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(maskValue(JSON.parse(line)));
      } catch {
        return maskText(line, pattern);
      }
    });
    writeFileSync(path, out.join("\n"));
  } catch (err) {
    rmSync(path, { force: true });
    warn(`could not mask ${path}, so it was removed: ${errorMessage(err)}`);
  }
}

/** The command as a person would type it, for evidence.json and logs. */
export function displayCommand(command: readonly string[]): string {
  if (command.length === 1) return command[0] ?? "";
  return command.map((a) => (NEEDS_QUOTES.test(a) || a === "" ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
}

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

/** The server and an in-memory client connected to it: the tool handlers run
 * in this process, exactly as an MCP client would call them. */
export async function connect(): Promise<ToolClient> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // Every toolset: SCREENCAST_TOOLSETS trims what an agent sees, not the CLI.
  await createServer({ toolsets: "all" }).connect(serverSide);
  const client = new Client({ name: "screencast-mcp-cli", version: VERSION });
  // The server reports capture crashes, dropped frames and ffmpeg warnings
  // as log messages; without a handler the SDK drops them (#570).
  client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
    const line = cliLogLine(n.params.level, n.params.data);
    if (line) process.stderr.write(line);
  });
  await client.connect(clientSide);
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
  try {
    let sessionId: string | null = null;
    try {
      const started = await mustCall(client, "start_recording", {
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
      });
      sessionId = String(started.sessionId);
      io.err(`screencast-mcp: recording ${opts.target} to ${String(started.outputPath)}\n`);
    } catch (err) {
      // No evidence is better than a blocked test run: run the command anyway.
      warn(`recording did not start, running the command without it: ${errorMessage(err)}`);
    }

    // --mark (#523): each matching output line becomes a live marker, stamped
    // by the server on the recording's own clock; calls run one at a time.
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
    ran = true;
    evidence.exitCode = await deps.run(opts.command, onLine);
    evidence.commandSec = Math.round(deps.now() - began) / 1000;
    await marking;
    if (opts.mark !== undefined) evidence.marks = marks;

    const failed = evidence.exitCode !== 0;
    const replay = opts.replaySec !== undefined;
    if (sessionId && replay && (failed || opts.artifacts === "always")) {
      // Saved while the buffer still runs, so the clip reaches the moment the
      // command ended; stop_recording below then discards the buffer (#401).
      try {
        const saved = await mustCall(client, "save_replay", {
          sessionId,
          lastSec: opts.replaySec,
          output: join(outDir, "recording.mp4"),
          overwrite: true,
        });
        evidence.recording = String(saved.outputPath);
        evidence.durationSec = typeof saved.durationSec === "number" ? saved.durationSec : null;
      } catch (err) {
        warn(`save_replay failed, so there is no recording of this run: ${errorMessage(err)}`);
      }
    }
    if (sessionId) {
      try {
        const stopped = await mustCall(client, "stop_recording", { sessionId });
        if (!replay) {
          evidence.recording = String(stopped.outputPath);
          evidence.durationSec = typeof stopped.durationSec === "number" ? stopped.durationSec : null;
        }
        evidence.status = typeof stopped.status === "string" ? stopped.status : null;
        // stop_recording reports endReason only for a session that had
        // already ended; one it stopped itself ended because we stopped it.
        evidence.endReason =
          typeof stopped.endReason === "string" ? stopped.endReason : evidence.status === "stopped" ? "stopped" : null;
        // A saved buffer's length is not when the capture ended, so no "at N s".
        const early = earlyEndWarning(evidence.status, evidence.endReason, replay ? null : evidence.durationSec);
        // The capture's own reason, so CI says why and not only "crashed" (#570).
        const cause = typeof stopped.error === "string" && stopped.error.trim() ? ` Cause: ${maskText(captureCause(stopped.error), opts.secretPattern)}` : "";
        if (early) warn(`${early}${cause}`);
      } catch (err) {
        warn(`stop_recording failed: ${errorMessage(err)}`);
      }
    }

    const first = marks[0];
    if (failed && first && evidence.durationSec !== null && evidence.durationSec > 0) {
      evidence.focus = { ...first, ...failureWindow(evidence.durationSec, first.t, opts.lastSec) };
    }
    const window = evidence.focus ? { start: evidence.focus.start, duration: evidence.focus.duration } : tailWindow(evidence.durationSec, opts.lastSec);
    const wanted = opts.artifacts === "always" || (opts.artifacts === "failure" && failed);
    // --redact-secrets covers everything in the evidence folder (#322): the
    // recording is replaced by its redacted render and the log and event
    // sidecars are masked, so no unredacted copy is left to upload. If the
    // scan fails, the recording is removed and the GIF and sheet skipped.
    let scanFailed = false;
    const kept = !(!failed && opts.discardOnSuccess);
    if (evidence.recording && opts.redactSecrets && kept) {
      try {
        const redacted = await redactCopy(client, evidence.recording, evidence.durationSec, opts.secretPattern, outDir, warn);
        evidence.redactions = redacted?.regions ?? 0;
        if (redacted) renameSync(redacted.path, evidence.recording);
      } catch (err) {
        warn(`secret scan failed, so the recording, GIF and contact sheet are left out: ${errorMessage(err)}`);
        scanFailed = true;
      }
      for (const kind of ["logs.jsonl", "events.jsonl"] as const) maskSidecar(sidecarPath(evidence.recording, kind), opts.secretPattern, warn);
    }
    if (evidence.recording && wanted) {
      const input: string | null = scanFailed ? null : evidence.recording;
      if (input && opts.gif) {
        try {
          const gif = await mustCall(client, "export_gif", {
            input,
            ...window,
            output: join(outDir, "evidence.gif"),
            overwrite: true,
          });
          evidence.gif = String(gif.outputPath);
        } catch (err) {
          warn(`export_gif failed: ${errorMessage(err)}`);
        }
      }
      if (input && opts.contactSheet) {
        try {
          const sheet = await mustCall(client, "contact_sheet", {
            input,
            output: join(outDir, "contact-sheet.png"),
            overwrite: true,
            returnImage: false,
          });
          evidence.contactSheet = String(sheet.outputPath);
        } catch (err) {
          warn(`contact_sheet failed: ${errorMessage(err)}`);
        }
      }
    }
    // After a failed scan the recording is unredacted: nothing more is made from it.
    if (evidence.recording && failed && opts.ocrErrors && !scanFailed) {
      evidence.errors = await ocrErrors(client, evidence.recording, window, outDir, warn, opts.secretPattern);
    }
    if (evidence.recording && failed && opts.bugReport && !scanFailed) {
      // The redacted repro package (#355). bug_report refuses to package
      // media it could not scan for secrets, so a missing OCR is a warning.
      evidence.bugReport = null;
      try {
        const pkg = await mustCall(client, "bug_report", {
          input: evidence.recording,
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
        });
        evidence.bugReport = join(String(pkg.outputDir), "report.md");
      } catch (err) {
        warn(`bug_report failed: ${errorMessage(err)}`);
      }
    }
    if (evidence.recording && (scanFailed || (!failed && opts.discardOnSuccess))) {
      try {
        // A scanner can hold the fresh mp4 for a moment (EBUSY/EPERM).
        rmSync(evidence.recording, { force: true, maxRetries: 5, retryDelay: 200 });
        if (!scanFailed) {
          // Discarded on success: its log, event and perf sidecars go too.
          const side = recordingSidecars(evidence.recording, readdirSync(dirname(evidence.recording)), outDir);
          for (const f of [...side.files, ...side.dirs]) rmSync(f, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
        evidence.recording = null;
      } catch (err) {
        warn(`could not delete ${evidence.recording}${scanFailed ? " (not redacted)" : ""}: ${errorMessage(err)}`);
      }
    }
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

/** Most frames the secret scan reads, spread over the recording. */
const REDACT_SCAN_FRAMES = 120;

/**
 * A copy of the recording with on-screen secrets blurred (#322), for the GIF
 * and contact sheet: find_text scans it for the secret pattern (whole lines,
 * as bug_report does) and redact_region blurs each match while it shows.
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
  const every = Math.max(1, Math.ceil((durationSec ?? 0) / REDACT_SCAN_FRAMES));
  const found = await mustCall(client, "find_text", {
    input: recording,
    scanEverySec: every,
    maxFrames: REDACT_SCAN_FRAMES,
    query: secretQuery(pattern),
    regex: true,
    redact: true,
    returnImage: false,
  });
  const regions = Array.isArray(found.redactRegions) ? (found.redactRegions as Array<Record<string, unknown>>) : [];
  if (regions.length === 0) return null;
  const out = await mustCall(client, "redact_region", {
    input: recording,
    regions,
    // Solid boxes: the redacted render replaces the recording, and a blur
    // can sometimes be read back.
    style: "box",
    output: join(outDir, ".redacted.mp4"),
    overwrite: true,
  });
  warn(`covered ${regions.length} on-screen secret region(s) in the recording and the shared files`);
  return { path: String(out.outputPath), regions: regions.length };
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
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer({ toolsets: "all" }).connect(serverSide);
  // A path, or a session id when no file by that name exists.
  const asSession = /^rec-/.test(target) && !existsSync(target);
  const client = new Client(
    { name: "screencast-mcp-review", version: VERSION },
    { capabilities: { roots: { listChanged: false }, experimental: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } },
  );
  // The page relays tool calls, so they are confined like any client's: to
  // the recording's folder and this folder (SCREENCAST_HOME always counts).
  const rootDirs = [...new Set([process.cwd(), ...(asSession ? [] : [dirname(resolve(target))])])];
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: rootDirs.map((d) => ({ uri: pathToFileURL(d).href })) }));
  await client.connect(clientSide);
  // The server asks for the roots once connected; wait until it has them.
  for (const deadline = Date.now() + 5_000; getClientRoots() === null && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 10));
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
