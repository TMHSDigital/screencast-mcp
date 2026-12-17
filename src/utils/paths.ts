/**
 * Output location and filename helpers.
 *
 * By default everything the server writes lands under SCREENCAST_HOME
 * (default: <homedir>/.screencast-mcp), NOT the current working directory, so
 * captures never accidentally land inside a checked-out repo. Callers may still
 * pass an `output` path per call: a relative one resolves under the tool's
 * SCREENCAST_HOME subdir (never the server's unpredictable cwd), and once the
 * allowed set is known (client roots or SCREENCAST_ALLOWED_DIRS) a path outside
 * it is refused (#221). The repo .gitignore is a second line of defence for the
 * case where output is pointed back into the project.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { mkdirSync, existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { ScreencastError } from "./errors.js";

export function homeRoot(): string {
  const override = process.env.SCREENCAST_HOME;
  // Trimmed and made absolute, as SCREENCAST_ALLOWED_DIRS entries are, so
  // stored paths do not depend on the server's working folder (#488).
  if (override && override.trim().length > 0) return resolve(override.trim());
  return join(homedir(), ".screencast-mcp");
}

export function subdir(name: "recordings" | "frames" | "screenshots" | "edits"): string {
  const dir = join(homeRoot(), name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The on-disk session registry path. */
export function registryPath(): string {
  const dir = homeRoot();
  mkdirSync(dir, { recursive: true });
  return join(dir, "sessions.json");
}

/** A compact UTC timestamp like 20260615-192430-880. */
export function stamp(date = new Date()): string {
  const iso = date.toISOString().replace(/[-:T]/g, "").replace(/\..+/, "");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${iso.slice(0, 8)}-${iso.slice(8, 14)}-${ms}`;
}

/** Short random suffix to make ids/filenames unique within the same ms. */
export function rand(n = 4): string {
  return Math.random().toString(36).slice(2, 2 + n);
}

/** An ffmpeg image-sequence pattern (`name` holds the `%0Nd`) inside `dir`. A
 * `%` in the directory itself is escaped as `%%` so ffmpeg reads it literally
 * (#238). */
export function sequencePattern(dir: string, name: string): string {
  return join(dir.replace(/%/g, "%%"), name);
}

// WebP counts (#501): the only .webp ffmpeg reads is a still one. It cannot
// decode an animated WebP at all, so there is no video to mistake it for.
const STILL_IMAGE = /\.(png|jpe?g|bmp|tiff?|webp)$/i;

/** True for a still-image path (png, jpg, bmp, tiff, webp): the one test
 * every tool and step uses. */
export function isStillImage(path: string): boolean {
  return STILL_IMAGE.test(path);
}

/** The output args for a single still image. ffmpeg's image2 muxer reads a `%`
 * in the file name as a sequence pattern (`b%dx.png` becomes `b1x.png`), so
 * `-update 1` keeps the name literal and the returned path real (#238). */
export function stillOutput(output: string): string[] {
  return STILL_IMAGE.test(output) ? ["-update", "1", output] : [output];
}

/** A unique scratch path in the OS temp dir for short-lived working files (a
 * concat list, a drawtext textfile). Kept out of SCREENCAST_HOME/edits so a hard
 * crash before cleanup leaves it where the OS reaps it, not next to outputs. */
export function tempPath(suffix = ""): string {
  return join(tmpdir(), `screencast-${stamp()}-${rand()}${suffix}`);
}

const ALLOWED_DIRS_ENV = "SCREENCAST_ALLOWED_DIRS";

/** Directories from SCREENCAST_ALLOWED_DIRS (`;`-separated on Windows, the
 * platform path delimiter elsewhere). Blank entries are ignored. */
export function envAllowedDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[ALLOWED_DIRS_ENV];
  if (!raw) return [];
  return raw
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => d.length > 0)
    .map((d) => resolve(d));
}

// Client roots (#221): null until the client reports them (or when it has no
// roots capability); "pending" between initialize and the first roots/list
// reply, so a call in that window is not let through unconfined.
let clientRoots: string[] | null | "pending" = null;

/** Record the client's roots as directories (null: the client sent none). */
export function setClientRoots(dirs: string[] | null | "pending"): void {
  clientRoots = dirs === null || dirs === "pending" ? dirs : dirs.map((d) => resolve(d));
  if (Array.isArray(clientRoots)) for (const wake of rootWaiters.splice(0)) wake();
}

const rootWaiters: Array<() => void> = [];

/** Resolves true once the client's roots are in effect, or false after
 * `timeoutMs` (#599: the CLI's review client waited in a 10 ms loop). */
export function whenClientRoots(timeoutMs: number): Promise<boolean> {
  if (Array.isArray(clientRoots)) return Promise.resolve(true);
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), timeoutMs);
    rootWaiters.push(() => {
      clearTimeout(timer);
      done(true);
    });
  });
}

/** The client's roots in effect, or null when it has not sent any. */
export function getClientRoots(): string[] | null {
  return Array.isArray(clientRoots) ? clientRoots : null;
}

/** Where outputs may go: null means unconfined (no client roots and no
 * SCREENCAST_ALLOWED_DIRS, the pre-#221 behavior). Otherwise SCREENCAST_HOME
 * is always included, so default outputs keep working. */
export function allowedOutputDirs(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const fromEnv = envAllowedDirs(env);
  if (clientRoots === null && fromEnv.length === 0) return null;
  const roots = Array.isArray(clientRoots) ? clientRoots : [];
  return [resolve(homeRoot()), ...fromEnv, ...roots];
}

function stripExtendedPrefix(p: string): string {
  return process.platform === "win32" ? p.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "") : p;
}

/** The path with its deepest existing ancestor replaced by its real path, so a
 * junction or symlink inside an allowed dir cannot point a write outside it.
 * A link whose target does not exist yet is followed to that target: a write
 * through it creates the target, so the target's place is what counts. */
function realish(path: string, depth = 0): string {
  const tail: string[] = [];
  let cur = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...[...tail].reverse());
    } catch {
      const target = depth < MAX_LINK_HOPS ? linkTarget(cur) : null;
      if (target !== null) return realish(join(target, ...[...tail].reverse()), depth + 1);
      const parent = dirname(cur);
      if (parent === cur) return stripExtendedPrefix(resolve(path));
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** Links followed before giving up on a chain (a loop resolves nowhere). */
const MAX_LINK_HOPS = 40;

/** Where a symlink or junction at `path` points, or null when it is not one. */
function linkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : null;
  } catch {
    return null;
  }
}

/** True when `path` is `dir` or inside it (case-insensitive on Windows). */
export function isWithin(path: string, dir: string): boolean {
  const rel = relative(realish(dir), realish(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True for a path Windows would open over the network or as a raw device:
 * UNC (\\host\share, //host/share), WebDAV (\\host@SSL@443\x), \\?\UNC\,
 * and \\.\ device paths. Opening one makes Windows authenticate to the host,
 * which leaks the user's NTLM credentials. A \\?\C:\ long local path is fine.
 * Pure. */
export function isNetworkPath(path: string): boolean {
  const p = path.trim();
  if (!/^[\\/]{2}/.test(p)) return false;
  return !/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(p);
}

/**
 * The network or device path a local path leads to through a symlink or
 * junction, or null. Read with lstat and readlink only: following the link
 * (realpath, open) would already contact the host.
 */
function networkLinkTarget(path: string, depth = 0): string | null {
  const full = resolve(path);
  const root = parse(full).root;
  const parts = full.slice(root.length).split(/[\\/]+/).filter((p) => p.length > 0);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let isLink: boolean;
    try {
      isLink = lstatSync(cur).isSymbolicLink();
    } catch {
      return null;
    }
    if (!isLink) continue;
    let target: string;
    try {
      target = readlinkSync(cur);
    } catch {
      return null;
    }
    if (isNetworkPath(target)) return target;
    if (depth >= MAX_LINK_HOPS) return null;
    return networkLinkTarget(join(resolve(dirname(cur), target), ...parts.slice(i + 1)), depth + 1);
  }
  return null;
}

/** Refuse a network (UNC/WebDAV) or device path before anything touches it,
 * written as one or reached through a link. */
export function assertLocalPath(path: string, label = "Path"): void {
  if (isNetworkPath(path)) {
    throw new ScreencastError(
      `${label} ${path} is a network or device path; only local files are allowed. ` +
        "Copy the file to a local folder first.",
    );
  }
  const via = networkLinkTarget(path);
  if (via !== null) {
    throw new ScreencastError(
      `${label} ${path} leads to a network or device path (${via}) through a link; only local files are allowed.`,
      "Copy the file to a local folder first.",
    );
  }
}

/** Playlists and stream descriptions: ffmpeg opens the files and addresses
 * written inside them, which no path check sees. */
const LIST_INPUT_EXTS = new Set([".m3u8", ".m3u", ".hls", ".mpd", ".sdp", ".ffconcat"]);

/** Refuse a playlist or stream list as an input, confined or not. */
export function assertNotListInput(path: string, label = "Input"): void {
  const ext = extname(path).toLowerCase();
  if (!LIST_INPUT_EXTS.has(ext)) return;
  throw new ScreencastError(
    `${label} ${path} is a playlist or stream list (${ext}); the files it names would be opened unchecked.`,
    "Pass the media file itself.",
  );
}

const callInputsStorage = new AsyncLocalStorage<string[]>();

/** Run `fn` with a per-call input list so resolveOutput and assertReplaceAllowed
 * refuse any output that resolves to one of the call's inputs. */
export function withCallInputs<T>(fn: () => T): T {
  return callInputsStorage.run([], fn);
}

/** Record an input path for the active tool call. */
export function noteCallInput(path: string): void {
  const inputs = callInputsStorage.getStore();
  if (inputs) inputs.push(path);
}

/** Inputs recorded for the active tool call (empty outside one). */
export function getCallInputs(): readonly string[] {
  return callInputsStorage.getStore() ?? [];
}

/** Refuse a read from outside the allowed dirs, when they are known. With no
 * client roots and no SCREENCAST_ALLOWED_DIRS, inputs are unconfined (as
 * outputs are); once either is set, a prompt-injected call cannot pull an
 * arbitrary file into a video or a tool result. */
export function assertInputAllowed(path: string, label = "Input"): void {
  assertLocalPath(path, label);
  assertNotListInput(path, label);
  const full = resolve(path);
  if (clientRoots === "pending" && envAllowedDirs().length === 0 && !isWithin(full, homeRoot())) {
    throw new ScreencastError(
      `${label} ${full} is outside SCREENCAST_HOME and the client's workspace roots have not loaded yet. ` +
        "Retry the call in a moment.",
    );
  }
  const allowed = allowedOutputDirs();
  if (allowed === null || allowed.some((dir) => isWithin(full, dir))) {
    noteCallInput(path);
    return;
  }
  throw new ScreencastError(
    `${label} ${full} is outside the allowed directories: ${allowed.join(", ")}. ` +
      `Move it under one of them, or add its folder to ${ALLOWED_DIRS_ENV} or the client's workspace roots.`,
  );
}

/**
 * Where compiled PowerShell helpers are cached: the per-user local app data
 * folder, never under SCREENCAST_HOME. A file there is loaded and run by
 * every later helper, and the home can sit in a synced or shared folder that
 * tool calls write into.
 */
export function shimCacheDir(): string {
  const local = process.env.LOCALAPPDATA?.trim();
  const base = local && isAbsolute(local) ? local : join(homedir(), process.platform === "win32" ? join("AppData", "Local") : ".cache");
  return join(base, "screencast-mcp", "shim-cache");
}

/** Refuse a write target outside the allowed dirs, when they are known. */
export function assertOutputAllowed(path: string): void {
  assertLocalPath(path, "Output");
  if (isWithin(path, shimCacheDir())) {
    throw new ScreencastError(`Output ${path} is inside the helper cache (${shimCacheDir()}), which tools do not write to.`);
  }
  if (clientRoots === "pending" && envAllowedDirs().length === 0 && !isWithin(path, homeRoot())) {
    throw new ScreencastError(
      `Output ${path} is outside SCREENCAST_HOME and the client's workspace roots have not loaded yet. ` +
        "Retry the call in a moment, or omit the path to write under SCREENCAST_HOME.",
    );
  }
  const allowed = allowedOutputDirs();
  if (allowed === null || allowed.some((dir) => isWithin(path, dir))) return;
  throw new ScreencastError(
    `Output ${path} is outside the allowed directories: ${allowed.join(", ")}. ` +
      `Write under one of them (a relative path lands in SCREENCAST_HOME), or add the folder to ` +
      `${ALLOWED_DIRS_ENV} or the client's workspace roots.`,
  );
}

/** With no confinement configured, outputs may go anywhere, but replacing an
 * existing file outside SCREENCAST_HOME is refused: `overwrite` is a
 * model-supplied argument, so a prompt-injected call could otherwise clobber
 * any file the user can write. Listing the folder in SCREENCAST_ALLOWED_DIRS
 * (or as a client root) allows it. */
export function assertOverwriteAllowed(path: string): void {
  if (allowedOutputDirs() !== null || isWithin(path, homeRoot())) return;
  throw new ScreencastError(
    `Refusing to replace ${path}: it is outside SCREENCAST_HOME and no allowed directories are set. ` +
      `Add its folder to ${ALLOWED_DIRS_ENV} (or the client's workspace roots) to allow overwriting there, ` +
      "or write to a new path.",
  );
}

function suggestOutputPath(path: string): string {
  const ext = extname(path);
  const stem = ext ? path.slice(0, -ext.length) : path;
  return `${stem}-edited${ext}`;
}

/** Refuse an output path that resolves to one of the call's inputs, even
 * when `overwrite: true` is passed, so an agent cannot clobber a source file
 * or orphan its sidecars. */
export function assertOutputNotInput(path: string, inputs: readonly string[] = getCallInputs()): void {
  const match = inputs.find((inp) => samePath(path, inp));
  if (match === undefined) return;
  throw new ScreencastError(
    `Output ${path} resolves to an input file (${match}); refusing to overwrite an input even with overwrite: true.`,
    `Write to a new path such as ${suggestOutputPath(path)}, or omit output to write a new file.`,
  );
}

/** The output guard for a file or folder written beside an output (a
 * sidecar, a report's files, a recording's parts): one that exists is
 * replaced only with overwrite, and never outside the allowed folders. */
export function assertReplaceAllowed(
  path: string,
  overwrite = false,
  inputs: readonly string[] = getCallInputs(),
): void {
  assertOutputNotInput(path, inputs);
  if (!existsSync(path)) return;
  if (!overwrite) {
    throw new ScreencastError(`Output already exists: ${path}. Pass overwrite: true to replace it, or choose a different path.`);
  }
  assertOverwriteAllowed(path);
}

/** Resolve a caller-supplied output path, or build a default under a subdir.
 *
 * A relative path resolves under `defaultDir` (a SCREENCAST_HOME subdir), not
 * the server's cwd, and the result must sit inside the allowed dirs when they
 * are known (#221).
 *
 * A caller-supplied path that already exists is refused unless the caller
 * passed overwrite: true - every ffmpeg builder runs with -y, so this is the
 * one place that stands between a reused path and a silently clobbered file.
 * Auto-generated default names are unique and skip the check. */
export function resolveOutput(
  provided: string | undefined,
  defaultDir: string,
  defaultName: string,
  overwrite = false,
  inputs: readonly string[] = getCallInputs(),
): string {
  if (provided && provided.trim().length > 0) {
    assertLocalPath(provided, "Output");
    const path = resolve(defaultDir, provided);
    assertOutputAllowed(path);
    assertOutputNotInput(path, inputs);
    if (existsSync(path)) {
      if (!overwrite) {
        throw new ScreencastError(
          `Output already exists: ${path}. Pass overwrite: true to replace it, ` +
            `or choose a different path.`,
        );
      }
      assertOverwriteAllowed(path);
    }
    // A new project folder is normal: create it (only after the path passed
    // the allowed-dirs check), so ffmpeg does not fail on it (#440).
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (err) {
      throw new ScreencastError(`Could not create the output folder ${dirname(path)}: ${(err as Error).message}`);
    }
    addOutputGrant(path, overwrite);
    return path;
  }
  const path = join(defaultDir, defaultName);
  addOutputGrant(path, false);
  return path;
}

/** Whether a resolved output may replace a file that is there when the edit
 * publishes it: the check above ran when the call started, minutes before. */
const outputGrants = new Map<string, boolean[]>();
const grantKey = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

function addOutputGrant(path: string, overwrite: boolean): void {
  const k = grantKey(path);
  // A few at most: a call that failed before its edit ran never takes its own.
  outputGrants.set(k, [...(outputGrants.get(k) ?? []), overwrite].slice(-8));
}

/** The overwrite grant of the newest call that resolved `path`, taken by
 * its edit job when it starts; undefined for a path resolveOutput did not
 * give out. */
export function takeOutputGrant(path: string): boolean | undefined {
  const k = grantKey(path);
  const grants = outputGrants.get(k);
  const grant = grants?.pop();
  if (grants && grants.length === 0) outputGrants.delete(k);
  return grant;
}

/** Resolve a caller-supplied output directory (relative under `defaultParent`)
 * and check it against the allowed dirs; undefined when none was given. */
export function resolveOutputDir(provided: string | undefined, defaultParent: string): string | undefined {
  if (!provided || provided.trim().length === 0) return undefined;
  assertLocalPath(provided, "Output directory");
  const dir = resolve(defaultParent, provided);
  assertOutputAllowed(dir);
  return dir;
}

function canonicalPath(p: string): string {
  const r = realish(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** Same file path, following links and comparing case-insensitively on Windows. */
export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}
