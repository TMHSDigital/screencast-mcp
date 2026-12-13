/**
 * The environment report behind the doctor tool (#195): which ffmpeg the server
 * found and what it can do, whether Windows capture and OCR work here, and the
 * settings in effect, so a missing feature shows up before a tool call fails.
 *
 * Parsing is pure; the probes (spawning ffmpeg, PowerShell) are thin wrappers.
 */
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { runPowerShell, psTimeoutMs } from "./powershell.js";
import { errorMessage, ScreencastError } from "./errors.js";
import { hasFilter } from "./ffmpeg.js";
import { systemProgram } from "./programs.js";
import { OCR_LANGUAGE_PATTERN } from "./ocr.js";
import { envFlagInvalid } from "./envFlag.js";

/** FFmpeg major version that transcribe (whisper) and backend "wgc" (gfxcapture) need. */
export const FFMPEG_FEATURE_MAJOR = 8;

interface FfmpegVersion {
  /** The version string as printed, e.g. "8.0-full_build-www.gyan.dev". */
  version: string | null;
  /** Major release, from the version string or (for git builds) libavutil. */
  major: number | null;
  /** True when the major release was inferred from libavutil (git builds). */
  inferred: boolean;
}

/** Parse `ffmpeg -version` / `ffprobe -version` output. Pure. */
export function parseFfmpegVersion(text: string): FfmpegVersion {
  const version = /^ff(?:mpeg|probe) version (\S+)/m.exec(text)?.[1] ?? null;
  const release = version ? /^n?(\d+)\.\d+/.exec(version) : null;
  if (release) return { version, major: Number(release[1]), inferred: false };
  // Git snapshots ("N-118000-g...", "2025-03-10-git-...") carry no release
  // number; libavutil's major tracks it (58 = FFmpeg 6, 59 = 7, 60 = 8).
  const avutil = /^\s*libavutil\s+(\d+)\./m.exec(text);
  if (avutil && Number(avutil[1]) >= 56) return { version, major: Number(avutil[1]) - 52, inferred: true };
  return { version, major: null, inferred: false };
}

/** Device names from `ffmpeg -devices` (e.g. gdigrab, dshow, lavfi). Pure. */
export function parseDevices(text: string): string[] {
  const out = new Set<string>();
  const body = text.split(/^\s*---\s*$/m).slice(1).join("\n") || text;
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s{0,2}[D ][E ]\s?[d ]?\s+([a-z0-9_,]+)\s/i.exec(line);
    if (m?.[1]) for (const name of m[1].split(",")) out.add(name);
  }
  return [...out];
}

/** A binary's combined output, or null when it fails or does not run.
 * Asynchronous (#497): doctor and bug_report
 * probe several binaries at once while other tool calls keep going. */
function runAsync(bin: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve(err ? null : `${stdout ?? ""}${stderr ?? ""}`);
      });
    } catch {
      resolve(null);
    }
  });
}

/** `bin -version` output, or null when it does not run. */
export function versionTextAsync(bin: string): Promise<string | null> {
  return runAsync(bin, ["-version"]);
}

/** `ffmpeg -devices` output, or null when it does not run. */
export function devicesTextAsync(ffmpeg: string): Promise<string | null> {
  return runAsync(ffmpeg, ["-hide_banner", "-devices"]);
}

/** Where a binary name resolves on PATH (an absolute path is returned as is). */
export async function locateAsync(bin: string): Promise<string | null> {
  if (isAbsolute(bin)) return bin;
  const out = await runAsync(process.platform === "win32" ? systemProgram("where") : "which", [bin]);
  return out?.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? null;
}

interface OcrStatus {
  available: boolean;
  /** The recognizer language find_text would use. */
  language: string | null;
  /** Every installed OCR language. */
  languages: string[];
  error?: string;
}

const PS_OCR_STATUS = `
$ErrorActionPreference = 'Stop'
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
[pscustomobject]@{ available = ($null -ne $e); language = $(if ($e) { $e.RecognizerLanguage.LanguageTag } else { $null }); languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) } | ConvertTo-Json -Compress
`;

/** Whether the Windows OCR engine (find_text) works here. Never throws. */
export async function ocrStatus(): Promise<OcrStatus> {
  if (process.platform !== "win32") {
    return { available: false, language: null, languages: [], error: "The Windows OCR engine is available on Windows only." };
  }
  try {
    const raw = JSON.parse(await runPowerShell(PS_OCR_STATUS, "OCR languages", { timeoutMs: psTimeoutMs(15_000) })) as {
      available?: boolean;
      language?: string | null;
      languages?: string[] | string;
    };
    const languages = Array.isArray(raw.languages) ? raw.languages : raw.languages ? [raw.languages] : [];
    // SCREENCAST_OCR_LANGUAGE is what every OCR call uses when set (#587).
    const configured = process.env.SCREENCAST_OCR_LANGUAGE?.trim();
    return { available: raw.available === true, language: configured || (raw.language ?? null), languages };
  } catch (err) {
    return { available: false, language: null, languages: [], error: errorMessage(err) };
  }
}

/** Environment variables the server reads. */
const ENV_SETTINGS = [
  "SCREENCAST_HOME",
  "SCREENCAST_ALLOWED_DIRS",
  "SCREENCAST_LOOPBACK_DEVICES",
  "FFMPEG_PATH",
  "FFPROBE_PATH",
  "SCREENCAST_WHISPER_MODEL",
  "SCREENCAST_MAX_RECORDING_SEC",
  "SCREENCAST_JOB_TIMEOUT_MS",
  "SCREENCAST_PS_TIMEOUT_MS",
  "SCREENCAST_OCR_LANGUAGE",
  "SCREENCAST_RETENTION_DAYS",
  "SCREENCAST_EDITS_RETENTION_DAYS",
  "SCREENCAST_CONFIRM_CAPTURE",
  "SCREENCAST_TOOLSETS",
  "SCREENCAST_DEBUG_JOBS",
] as const;

/** What each module does with a bad value, for the doctor message. */
const NUMERIC_SETTINGS: Array<{ name: string; ok: (n: number) => boolean; want: string; otherwise: string }> = [
  { name: "SCREENCAST_MAX_RECORDING_SEC", ok: (n) => Number.isInteger(n) && n >= 0 && n <= 7 * 24 * 3600, want: "an integer from 0 (no cap) to 604800", otherwise: "start_recording fails until it is fixed" },
  { name: "SCREENCAST_JOB_TIMEOUT_MS", ok: (n) => Number.isInteger(n) && n > 0, want: "a positive integer (milliseconds)", otherwise: "edits use the default timeout" },
  { name: "SCREENCAST_PS_TIMEOUT_MS", ok: (n) => Number.isInteger(n) && n > 0, want: "a positive integer (milliseconds)", otherwise: "the PowerShell helpers use their default limits" },
  { name: "SCREENCAST_RETENTION_DAYS", ok: (n) => Number.isFinite(n) && n >= 0, want: "a number of days (0 = off)", otherwise: "nothing is pruned" },
  { name: "SCREENCAST_EDITS_RETENTION_DAYS", ok: (n) => Number.isFinite(n) && n >= 0, want: "a number of days (0 = off)", otherwise: "no edit is pruned" },
];
const CONFIRM_VALUES = ["auto", "1", "true", "yes", "on", "always", "0", "false", "no", "off", "never"];

/** Settings whose value the server cannot use as written, one message each
 * (#361): a typo such as "7d" or "10m" is otherwise ignored without a word.
 * Pure. */
export function settingProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const s of NUMERIC_SETTINGS) {
    const raw = env[s.name];
    if (raw === undefined || raw.trim() === "") continue;
    if (!s.ok(Number(raw.trim()))) out.push(`${s.name}="${raw}" is not ${s.want}, so ${s.otherwise}.`);
  }
  if (envFlagInvalid(env.SCREENCAST_DEBUG_JOBS)) {
    out.push(`SCREENCAST_DEBUG_JOBS="${env.SCREENCAST_DEBUG_JOBS}" is not 1/true/yes/on or 0/false/no/off, so edit jobs are not traced.`);
  }
  const confirm = env.SCREENCAST_CONFIRM_CAPTURE;
  if (confirm !== undefined && confirm.trim() !== "" && !CONFIRM_VALUES.includes(confirm.trim().toLowerCase())) {
    out.push(`SCREENCAST_CONFIRM_CAPTURE="${confirm}" is not auto, always (1/true/yes/on) or off (0/false/no/never), so every capture asks first, as with always.`);
  }
  return out;
}

/** What is wrong with SCREENCAST_OCR_LANGUAGE given the installed OCR
 * languages, or null (#587): every OCR call fails on a value that is not a
 * tag or not installed, while the profile language would have worked. Pure. */
export function ocrLanguageProblem(env: NodeJS.ProcessEnv, installed: readonly string[]): string | null {
  const raw = env.SCREENCAST_OCR_LANGUAGE?.trim();
  if (!raw) return null;
  if (!OCR_LANGUAGE_PATTERN.test(raw)) return `SCREENCAST_OCR_LANGUAGE="${raw}" is not a language tag (such as en-US), so every OCR call fails.`;
  if (installed.length > 0 && !installed.some((l) => l.toLowerCase() === raw.toLowerCase())) {
    return `SCREENCAST_OCR_LANGUAGE="${raw}" is not an installed OCR language (installed: ${installed.join(", ")}), so every OCR call fails. Install it (Settings > Time & language > Language) or pick one of those.`;
  }
  return null;
}

/** The set ones, with their values; unset ones as null. Pure. */
export function envSettings(env: NodeJS.ProcessEnv = process.env): Record<string, string | null> {
  return Object.fromEntries(
    ENV_SETTINGS.map((name) => {
      const value = env[name];
      return [name, value && value.trim().length > 0 ? value : null];
    }),
  );
}

/** Optional ffmpeg filters, and the tools that need them. One with a
 * `fallback` is listed but never a problem: the tool works without it. */
export const KEY_FILTERS: Array<{ filter: string; tools: string; why: string; fallback?: string }> = [
  { filter: "whisper", tools: "transcribe", why: `FFmpeg ${FFMPEG_FEATURE_MAJOR}+ built with whisper.cpp` },
  { filter: "gfxcapture", tools: 'backend: "wgc" (screenshot, start_recording, find_text)', why: `FFmpeg ${FFMPEG_FEATURE_MAJOR}+ on Windows` },
  { filter: "subtitles", tools: "burn_subtitles", why: "libass" },
  { filter: "drawtext", tools: "title_card, callout, contact_sheet labels, produce", why: "libfreetype" },
  { filter: "afftdn", tools: "denoise", why: "a standard build" },
  { filter: "loudnorm", tools: "normalize_audio", why: "a standard build" },
  { filter: "xfade", tools: "xfade_transition, assemble_highlights", why: "FFmpeg 4.3+" },
  // Two-pass stabilizing (#432); both come from libvidstab.
  { filter: "vidstabdetect", tools: "pipeline enhance stabilize (two-pass)", why: "libvidstab", fallback: "deshake" },
  { filter: "vidstabtransform", tools: "pipeline enhance stabilize (two-pass)", why: "libvidstab", fallback: "deshake" },
];

/** Which stabilizer `enhance { stabilize: true }` uses by default (#432). Pure. */
export function stabilizerFor(filters: Record<string, boolean>): "vidstab" | "deshake" {
  return filters.vidstabdetect && filters.vidstabtransform ? "vidstab" : "deshake";
}

/** The hint for a filter only full ffmpeg builds have. */
export const FULL_BUILD_HINT = "Install a full ffmpeg build, e.g. `winget install Gyan.FFmpeg`.";

/** Throw "This ffmpeg has no <name> filter (it needs <lib>)<context>." with
 * the full-build hint unless the filter is there (#500: one wording). */
export function requireFilter(name: string, lib: string, context = ""): void {
  if (!hasFilter(name)) throw new ScreencastError(`This ffmpeg has no ${name} filter (it needs ${lib})${context}.`, FULL_BUILD_HINT);
}
