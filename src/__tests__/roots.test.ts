/**
 * Output confinement (#221): relative outputs land under SCREENCAST_HOME, and
 * once the allowed set is known (client roots or SCREENCAST_ALLOWED_DIRS) an
 * output outside it is refused - in the helpers and through a real client
 * that advertises roots.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  allowedOutputDirs,
  envAllowedDirs,
  getClientRoots,
  assertLocalPath,
  isNetworkPath,
  isWithin,
  resolveOutput,
  resolveOutputDir,
  setClientRoots,
} from "../utils/paths.js";
import { rootDirs } from "../utils/roots.js";
import { assertArgPaths } from "../utils/argPaths.js";

vi.mock("../utils/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg-not-called", ffprobe: "ffprobe-not-called" }),
}));

const base = mkdtempSync(join(tmpdir(), "sc-roots-"));
const home = join(base, "home");
const project = join(base, "project");
const elsewhere = join(base, "elsewhere");
for (const d of [home, project, elsewhere]) mkdirSync(d, { recursive: true });
const savedHome = process.env.SCREENCAST_HOME;
const savedAllowed = process.env.SCREENCAST_ALLOWED_DIRS;

beforeAll(() => {
  process.env.SCREENCAST_HOME = home;
  delete process.env.SCREENCAST_ALLOWED_DIRS;
});
afterEach(() => {
  setClientRoots(null);
  delete process.env.SCREENCAST_ALLOWED_DIRS;
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.SCREENCAST_HOME;
  else process.env.SCREENCAST_HOME = savedHome;
  if (savedAllowed !== undefined) process.env.SCREENCAST_ALLOWED_DIRS = savedAllowed;
  rmSync(base, { recursive: true, force: true });
});

describe("relative outputs", () => {
  it("resolve under the tool's default dir, not the cwd", () => {
    const edits = join(home, "edits");
    expect(resolveOutput("clip.mp4", edits, "d.mp4")).toBe(join(edits, "clip.mp4"));
    expect(resolveOutput(join("sub", "clip.mp4"), edits, "d.mp4")).toBe(join(edits, "sub", "clip.mp4"));
    expect(resolveOutputDir("run1", join(home, "frames"))).toBe(join(home, "frames", "run1"));
    expect(resolveOutputDir(undefined, join(home, "frames"))).toBeUndefined();
  });
});

describe("isWithin", () => {
  it("accepts the dir itself and descendants, rejects siblings and parents", () => {
    expect(isWithin(project, project)).toBe(true);
    expect(isWithin(join(project, "a", "b.mp4"), project)).toBe(true);
    expect(isWithin(join(project, "..", "elsewhere", "x.mp4"), project)).toBe(false);
    expect(isWithin(`${project}-evil${"/"}x.mp4`, project)).toBe(false);
    expect(isWithin(base, project)).toBe(false);
  });
  it("judges a link that points at a path not created yet by where it points", (ctx) => {
    const file = join(project, "pending.mp4");
    const dir = join(project, "pending-dir");
    try {
      symlinkSync(join(elsewhere, "not-yet.mp4"), file, "file");
      symlinkSync(join(elsewhere, "not-yet-dir"), dir, "junction");
    } catch {
      ctx.skip(); // creating links needs a privilege this machine may not grant
    }
    try {
      expect(isWithin(file, project)).toBe(false);
      expect(isWithin(join(dir, "x.mp4"), project)).toBe(false);
      expect(isWithin(file, elsewhere)).toBe(true);
    } finally {
      rmSync(file, { force: true });
      rmSync(dir, { force: true, recursive: true });
    }
  });
  it("refuses a local link whose target is a network path, without following it", (ctx) => {
    const file = join(project, "share-link.mp4");
    const dir = join(project, "share-dir");
    try {
      symlinkSync("\\\\127.0.0.1\\no-such-share-test\\x.mp4", file, "file");
      symlinkSync("\\\\127.0.0.1\\no-such-share-test", dir, "dir");
    } catch {
      ctx.skip(); // creating links needs a privilege this machine may not grant
    }
    try {
      expect(() => assertLocalPath(file, "Input")).toThrow(/leads to a network or device path/);
      expect(() => assertLocalPath(join(dir, "sub", "x.mp4"), "Input")).toThrow(/through a link/);
      expect(() => assertLocalPath(join(project, "plain.mp4"), "Input")).not.toThrow();
    } finally {
      rmSync(file, { force: true });
      rmSync(dir, { force: true, recursive: true });
    }
  });
  it.runIf(process.platform === "win32")("ignores case on Windows", () => {
    expect(isWithin(join(project.toUpperCase(), "x.mp4"), project)).toBe(true);
  });
});

describe("allowed output dirs", () => {
  it("are unconfined with no client roots and no SCREENCAST_ALLOWED_DIRS", () => {
    expect(allowedOutputDirs()).toBeNull();
    expect(resolveOutput(join(elsewhere, "a.mp4"), home, "d.mp4")).toBe(join(elsewhere, "a.mp4"));
  });
  it("parse SCREENCAST_ALLOWED_DIRS on the path delimiter, skipping blanks", () => {
    expect(envAllowedDirs({ SCREENCAST_ALLOWED_DIRS: ` ${project}${delimiter}${delimiter}${elsewhere} ` })).toEqual([project, elsewhere]);
    expect(envAllowedDirs({})).toEqual([]);
  });
  it("confine to SCREENCAST_HOME plus SCREENCAST_ALLOWED_DIRS when set", () => {
    process.env.SCREENCAST_ALLOWED_DIRS = project;
    expect(allowedOutputDirs()).toEqual([home, project]);
    expect(resolveOutput(join(project, "a.mp4"), home, "d.mp4")).toBe(join(project, "a.mp4"));
    expect(resolveOutput("rel.mp4", join(home, "edits"), "d.mp4")).toBe(join(home, "edits", "rel.mp4"));
    expect(() => resolveOutput(join(elsewhere, "a.mp4"), home, "d.mp4")).toThrow(/outside the allowed directories/);
    expect(() => resolveOutput(join(home, "..", "elsewhere", "a.mp4"), home, "d.mp4")).toThrow(/outside/);
    expect(() => resolveOutputDir(elsewhere, home)).toThrow(/outside/);
  });
  it("confine to the client's roots once known, even an empty list", () => {
    setClientRoots([project]);
    expect(getClientRoots()).toEqual([project]);
    expect(resolveOutput(join(project, "a.mp4"), home, "d.mp4")).toBe(join(project, "a.mp4"));
    expect(() => resolveOutput(join(elsewhere, "a.mp4"), home, "d.mp4")).toThrow(/outside/);
    setClientRoots([]);
    expect(() => resolveOutput(join(project, "a.mp4"), home, "d.mp4")).toThrow(/outside/);
    expect(resolveOutput(join(home, "a.mp4"), home, "d.mp4")).toBe(join(home, "a.mp4"));
  });
  it("hold writes outside SCREENCAST_HOME while the first roots list is pending", () => {
    setClientRoots("pending");
    expect(getClientRoots()).toBeNull();
    expect(() => resolveOutput(join(project, "a.mp4"), home, "d.mp4")).toThrow(/not loaded yet/);
    expect(resolveOutput(join(home, "a.mp4"), home, "d.mp4")).toBe(join(home, "a.mp4"));
  });
});

describe("rootDirs", () => {
  it("keeps file roots as directories and skips other schemes", () => {
    expect(
      rootDirs([{ uri: pathToFileURL(project).href }, { uri: "https://example.com/repo" }, { uri: "file://[bad" }]),
    ).toEqual([project]);
  });
});

describe("client roots over MCP", () => {
  let createServer: typeof import("../server.js").createServer;
  // Load every tool module in a hook (30 s), not under the 5 s per-test timeout (#370).
  beforeAll(async () => {
    ({ createServer } = await import("../server.js"));
  }, 30_000);

  it("reads roots after initialize, refuses outputs outside them, and follows list_changed", async () => {
    let roots = [{ uri: pathToFileURL(project).href, name: "project" }];
    const client = new Client({ name: "roots-test", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots }));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      await vi.waitFor(() => expect(getClientRoots()).toEqual([project]));
      const input = join(home, "in.mp4");
      writeFileSync(input, "x");
      const trim = (output: string) =>
        client.callTool({ name: "trim", arguments: { input, start: 0, duration: 1, output } });

      const refused = await trim(join(elsewhere, "out.mp4"));
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toMatch(/outside the allowed directories/);

      roots = [{ uri: pathToFileURL(elsewhere).href, name: "elsewhere" }];
      await client.sendRootsListChanged();
      await vi.waitFor(() => expect(getClientRoots()).toEqual([elsewhere]));
      const moved = await trim(join(project, "out.mp4"));
      expect(JSON.stringify(moved.content)).toMatch(/outside the allowed directories/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps the newest roots list when an older reply arrives after it", async () => {
    const client = new Client({ name: "roots-test", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
    const asRoots = (dirs: string[]) => dirs.map((d) => ({ uri: pathToFileURL(d).href, name: d }));
    let current = [project];
    const delays = [0, 300, 0];
    let n = 0;
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      const snapshot = asRoots(current);
      await new Promise((r) => setTimeout(r, delays[Math.min(n++, delays.length - 1)]));
      return { roots: snapshot };
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      await vi.waitFor(() => expect(getClientRoots()).toEqual([project]));
      current = [project, elsewhere];
      await client.sendRootsListChanged(); // this reply is slow
      await new Promise((r) => setTimeout(r, 20));
      current = [project];
      await client.sendRootsListChanged(); // this one is fast
      await new Promise((r) => setTimeout(r, 600));
      expect(getClientRoots()).toEqual([project]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  /** Connect a client; `listRoots` answers roots/list (throw to fail it). */
  async function connect(listRoots: (() => Array<{ uri: string; name: string }>) | null) {
    const client = new Client(
      { name: "roots-test", version: "0.0.0" },
      { capabilities: listRoots ? { roots: { listChanged: true } } : {} },
    );
    if (listRoots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: listRoots() }));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it("fails closed when the first roots/list errors: only SCREENCAST_HOME stays writable (#398)", async () => {
    setClientRoots(["sentinel"]);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client, close } = await connect(() => {
      throw new Error("roots unavailable");
    });
    try {
      await vi.waitFor(() => expect(getClientRoots()).toEqual([]));
      const input = join(home, "in.mp4");
      writeFileSync(input, "x");
      const refused = await client.callTool({ name: "trim", arguments: { input, start: 0, duration: 1, output: join(project, "out.mp4") } });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toMatch(/outside the allowed directories/);
      expect(stderr.mock.calls.some(([s]) => String(s).includes("roots/list failed"))).toBe(true);
    } finally {
      stderr.mockRestore();
      await close();
    }
  });

  it("keeps the previous roots when a refresh errors (#398)", async () => {
    let fail = false;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client, close } = await connect(() => {
      if (fail) throw new Error("roots unavailable");
      return [{ uri: pathToFileURL(project).href, name: "project" }];
    });
    try {
      await vi.waitFor(() => expect(getClientRoots()).toEqual([project]));
      fail = true;
      await client.sendRootsListChanged();
      await vi.waitFor(() => expect(stderr.mock.calls.some(([s]) => String(s).includes("roots/list failed"))).toBe(true));
      expect(getClientRoots()).toEqual([project]);
    } finally {
      stderr.mockRestore();
      await close();
    }
  });

  it("leaves outputs unconfined by roots for a client without the roots capability (#398)", async () => {
    setClientRoots(["sentinel"]);
    const { close } = await connect(null);
    try {
      await vi.waitFor(() => expect(getClientRoots()).toBeNull());
    } finally {
      await close();
    }
  });
});

describe("network and device paths", () => {
  it("are recognised: UNC, forward-slash UNC, WebDAV, \\?\\UNC and \\.\\ forms", () => {
    for (const p of [
      String.raw`\\host\share\a.mp4`,
      "//host/share/a.mp4",
      String.raw`\\host@SSL@443\x\a.mp4`,
      String.raw`\\?\UNC\host\share\a.mp4`,
      String.raw`\\.\pipe\x`,
      String.raw`\/host/x`,
    ]) {
      expect(isNetworkPath(p), p).toBe(true);
    }
    for (const p of [String.raw`C:\a\b.mp4`, String.raw`\\?\C:\long\b.mp4`, String.raw`rel\b.mp4`, "/tmp/b.mp4"]) {
      expect(isNetworkPath(p), p).toBe(false);
    }
  });

  it("are refused as outputs before anything touches them, even when unconfined", () => {
    expect(() => resolveOutput(String.raw`\\host\share\o.mp4`, home, "x.mp4")).toThrow(/network or device path/);
    expect(() => resolveOutputDir("//host/share", home)).toThrow(/network or device path/);
  });

  it("are refused in any path argument, including nested pipeline steps", () => {
    expect(() => assertArgPaths({ input: String.raw`\\host\s\a.mp4` })).toThrow(/network or device path/);
    expect(() => assertArgPaths({ inputs: [String.raw`C:\a.mp4`, "//host/s/b.mp4"] })).toThrow(/network/);
    expect(() => assertArgPaths({ steps: [{ op: "overlay", overlay: String.raw`\\h\s\o.png` }] })).toThrow(/network/);
    expect(() => assertArgPaths({ model: String.raw`\\h\s\ggml.bin` })).toThrow(/network/);
    expect(() => assertArgPaths({ text: "// a code comment" })).not.toThrow();
  });

  it("are refused in path fields of listed objects and in perf/fromEdit", () => {
    const unc = String.raw`\\host\s\x`;
    expect(() => assertArgPaths({ inputs: [{ path: `${unc}.mp4` }, { path: String.raw`C:\b.mp4` }] })).toThrow(/network/);
    expect(() => assertArgPaths({ logs: [{ path: `${unc}.log`, label: "app" }] })).toThrow(/network/);
    expect(() => assertArgPaths({ subtitleTracks: [{ file: `${unc}.srt` }] })).toThrow(/network/);
    expect(() => assertArgPaths({ input: String.raw`C:\a.mp4`, perf: `${unc}.perf.jsonl` })).toThrow(/network/);
    expect(() => assertArgPaths({ fromEdit: `${unc}.edit.json` })).toThrow(/network/);
    expect(() => assertArgPaths({ perf: true })).not.toThrow();
  });
});

describe("input confinement", () => {
  it("is off with no roots and no SCREENCAST_ALLOWED_DIRS", () => {
    expect(() => assertArgPaths({ input: join(elsewhere, "a.mp4") })).not.toThrow();
  });

  it("follows the allowed dirs once known; tool assets and keywords are exempt", () => {
    setClientRoots([project]);
    expect(() => assertArgPaths({ input: join(project, "a.mp4") })).not.toThrow();
    expect(() => assertArgPaths({ input: join(home, "recordings", "a.mp4") })).not.toThrow();
    expect(() => assertArgPaths({ subtitles: join(elsewhere, "a.srt") })).toThrow(/outside the allowed directories/);
    expect(() => assertArgPaths({ clips: [join(project, "a.mp4"), join(elsewhere, "b.mp4")] })).toThrow(/outside/);
    expect(() => assertArgPaths({ transcript: "whisper", fontFile: join(elsewhere, "f.ttf") })).not.toThrow();
    expect(() => assertArgPaths({ inputs: [{ path: join(project, "a.mp4") }, { path: join(elsewhere, "b.mp4") }] })).toThrow(/outside/);
    expect(() => assertArgPaths({ subtitleTracks: [{ file: join(elsewhere, "a.srt") }] })).toThrow(/outside/);
    expect(() => assertArgPaths({ fromEdit: join(elsewhere, "o.mp4.edit.json") })).toThrow(/outside/);
  });
});

describe("overwrite when unconfined", () => {
  it("is refused outside SCREENCAST_HOME and allowed inside it or in an allowed dir", () => {
    const outside = join(elsewhere, "exists.mp4");
    const inside = join(home, "exists.mp4");
    writeFileSync(outside, "x");
    writeFileSync(inside, "x");
    expect(() => resolveOutput(outside, home, "x.mp4", true)).toThrow(/Refusing to replace/);
    expect(resolveOutput(inside, home, "x.mp4", true)).toBe(inside);
    process.env.SCREENCAST_ALLOWED_DIRS = elsewhere;
    expect(resolveOutput(outside, home, "x.mp4", true)).toBe(outside);
  });
});
