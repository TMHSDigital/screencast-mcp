/**
 * The command line's arguments (#599): the record flags, their parsing and
 * usage text, and the subcommand dispatch table. Moved out of cli.ts, which
 * re-exports all of it.
 */
import { MAX_RECORDING_CAP_SEC } from "../utils/targets.js";
import { MAX_REPLAY_SEC, MIN_REPLAY_SEC } from "../utils/replay.js";
import { MAX_CLIP_SEC } from "../utils/bugReport.js";
import { parseSetupArgs, SETUP_USAGE, type SetupOptions } from "../setup.js";
import { QUALITIES } from "../utils/encode.js";
import { CAPTURE_BACKENDS } from "../utils/startPlan.js";
import { errorMessage } from "../utils/errors.js";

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
