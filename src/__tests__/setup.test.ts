/**
 * #267: `screencast-mcp setup` against a fake filesystem, environment, and
 * process runner. Nothing is installed or written to the real machine.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { parseCliArgs } from "../cli.js";
import type { DoctorReport } from "../utils/doctorReport.js";
import {
  backupPath,
  checklist,
  claudeCodeArgs,
  lineDiff,
  mergeServerConfig,
  parseSetupArgs,
  runSetup,
  SETUP_USAGE,
  shellLine,
  WINGET_FFMPEG,
  WHISPER_MODELS,
  whisperModelUrl,
  type ExecResult,
  type SetupDeps,
  type SetupOptions,
} from "../setup.js";

const HOME = join("C:", "Users", "me");
const APPDATA = join(HOME, "AppData", "Roaming");
const DESKTOP = join(APPDATA, "Claude", "claude_desktop_config.json");
const CURSOR = join(HOME, ".cursor", "mcp.json");
const VSCODE = join(APPDATA, "Code", "User", "mcp.json");

const healthy: Partial<DoctorReport> = {
  ok: true,
  problems: [],
  server: { version: "1.0.0", node: "v22.10.0", platform: "win32", arch: "x64" },
  ffmpeg: { found: true, path: "C:/ffmpeg/bin/ffmpeg.exe", version: "8.0", major: 8, meetsFfmpeg8: true },
  ffprobe: { found: true, path: "C:/ffmpeg/bin/ffprobe.exe", version: "8.0", major: 8 },
  devices: { gdigrab: true, dshow: true },
  wgc: { available: true },
  ocr: { available: true, language: "en-US", languages: ["en-US"] },
  tts: { available: true, voices: ["Microsoft David (en-US)"] },
  env: {},
};

function fakeDeps(opts: {
  files?: Record<string, string>;
  dirs?: string[];
  report?: Partial<DoctorReport>;
  exec?: (cmd: string, args: readonly string[]) => ExecResult;
  confirm?: boolean;
  /** What a download writes: its bytes and SHA-256, or an error. */
  download?: { bytes: number; sha256: string } | Error;
  arch?: string;
}) {
  const files = new Map(Object.entries(opts.files ?? {}));
  const dirs = new Set(opts.dirs ?? []);
  const execs: string[] = [];
  const prompts: string[] = [];
  const out: string[] = [];
  const opened: string[] = [];
  let clips = 0;
  const downloads: string[] = [];
  const sizes = new Map<string, number>();
  const deps: SetupDeps = {
    out: (s) => void out.push(s),
    err: (s) => void out.push(s),
    env: { APPDATA },
    platform: "win32",
    arch: opts.arch ?? "x64",
    home: HOME,
    fs: {
      exists: (p) => files.has(p) || dirs.has(p),
      readFile: (p) => {
        const t = files.get(p);
        if (t === undefined) throw new Error(`ENOENT ${p}`);
        return t;
      },
      writeFile: (p, s) => void files.set(p, s),
      mkdir: (p) => void dirs.add(p),
      copyFile: (a, b) => void files.set(b, files.get(a) ?? ""),
    },
    exec: async (cmd, args) => {
      execs.push(`${cmd} ${args.join(" ")}`);
      return opts.exec?.(cmd, args) ?? { code: 1, stdout: "", stderr: "not found" };
    },
    doctor: async () => opts.report ?? healthy,
    confirm: async (question) => {
      prompts.push(question);
      return opts.confirm ?? false;
    },
    testClip: async () => {
      clips++;
      return "C:/rec/test.gif";
    },
    open: async (p) => void opened.push(p),
    now: () => new Date(2026, 9, 31, 14, 22, 33),
    modelsDir: MODELS,
    download: async (url, dest) => {
      downloads.push(url);
      if (opts.download instanceof Error) throw opts.download;
      const got = opts.download ?? { bytes: 0, sha256: "" };
      sizes.set(dest, got.bytes);
      return got;
    },
    rename: (from, to) => {
      sizes.set(to, sizes.get(from) ?? 0);
      sizes.delete(from);
    },
    remove: (p) => void sizes.delete(p),
    fileSize: (p) => sizes.get(p) ?? null,
  };
  return { deps, files, dirs, execs, prompts, text: () => out.join(""), opened, clips: () => clips, downloads, sizes };
}

const opts = (argv: string[] = []): SetupOptions => parseSetupArgs(argv);
const MODELS = join(HOME, ".screencast-mcp", "models");

describe("setup --whisper-model (#463)", () => {
  const base = WHISPER_MODELS["base.en"];
  const dest = join(MODELS, base.file);

  it("parses the model name and refuses an unknown one", () => {
    expect(opts(["--whisper-model", "base.en"]).whisperModel).toBe("base.en");
    expect(opts(["--whisper-model=tiny"]).whisperModel).toBe("tiny");
    expect(() => opts(["--whisper-model", "large-v9"])).toThrow(/unknown model "large-v9"/);
    expect(() => opts(["--whisper-model"])).toThrow(/needs a model name/);
  });

  it("downloads into the models folder and keeps it when the hash and size match", async () => {
    const f = fakeDeps({ download: { bytes: base.bytes, sha256: base.sha256 } });
    expect(await runSetup(opts(["--whisper-model", "base.en", "--yes", "--clients", "none"]), f.deps)).toBe(0);
    expect(f.downloads).toEqual([whisperModelUrl(base.file)]);
    expect(f.sizes.get(dest)).toBe(base.bytes);
    expect(f.sizes.has(`${dest}.part`)).toBe(false);
    expect(f.text()).toContain("no config change");
  });

  it("deletes a download that does not match its pinned hash, and fails", async () => {
    const f = fakeDeps({ download: { bytes: base.bytes, sha256: "0".repeat(64) } });
    expect(await runSetup(opts(["--whisper-model", "base.en", "--yes", "--clients", "none"]), f.deps)).toBe(1);
    expect(f.sizes.size).toBe(0);
    expect(f.text()).toContain("did not match");
  });

  it("fails cleanly when the download errors, leaving no partial file", async () => {
    const f = fakeDeps({ download: new Error("ECONNRESET") });
    expect(await runSetup(opts(["--whisper-model", "tiny.en", "--yes", "--clients", "none"]), f.deps)).toBe(1);
    expect(f.sizes.size).toBe(0);
    expect(f.text()).toContain("the download failed: ECONNRESET");
  });

  it("only prints the plan in a dry run, asks before downloading, and skips a model already there", async () => {
    const dry = fakeDeps({});
    await runSetup(opts(["--whisper-model", "base.en", "--dry-run", "--clients", "none"]), dry.deps);
    expect(dry.downloads).toEqual([]);
    expect(dry.text()).toContain(`would download ${whisperModelUrl(base.file)} (148 MB)`);

    const declined = fakeDeps({ confirm: false });
    await runSetup(opts(["--whisper-model", "base.en", "--clients", "none"]), declined.deps);
    expect(declined.downloads).toEqual([]);
    expect(declined.text()).toContain("skipped");

    const have = fakeDeps({});
    have.sizes.set(dest, base.bytes);
    await runSetup(opts(["--whisper-model", "base.en", "--yes", "--clients", "none"]), have.deps);
    expect(have.downloads).toEqual([]);
    expect(have.text()).toContain("already in");
  });
});

describe("shellLine (#489)", () => {
  it("joins the fixed words setup runs, and refuses one that would need quoting", () => {
    expect(shellLine("claude", claudeCodeArgs("win32"))).toBe("claude mcp add --scope user screencast -- cmd /c npx -y @tmhs/screencast-mcp");
    expect(shellLine("winget", WINGET_FFMPEG)).toBe(`winget ${WINGET_FFMPEG.join(" ")}`);
    for (const bad of ["C:\\a b", "x&y", 'q"', ""]) expect(() => shellLine("claude", [bad])).toThrow(/Not a plain word/);
  });
});

describe("parseSetupArgs", () => {
  it("applies the defaults and reads every flag", () => {
    expect(opts()).toEqual({ yes: false, dryRun: false, install: true, clients: "detected", force: false, test: false });
    expect(opts(["--yes", "--dry-run", "--no-install", "--force", "--test", "--clients=cursor,vscode"])).toEqual({
      yes: true, dryRun: true, install: false, clients: ["cursor", "vscode"], force: true, test: true,
    });
    expect(opts(["--clients", "none"]).clients).toBe("none");
  });
  it("rejects unknown flags and clients", () => {
    expect(() => opts(["--bogus"])).toThrow(/Unknown setup option/);
    expect(() => opts(["--clients", "emacs"])).toThrow(/unknown client "emacs"/);
  });
  it("is reachable from the CLI", () => {
    expect(parseCliArgs(["setup", "--yes"])).toMatchObject({ kind: "setup", options: { yes: true } });
    expect(() => parseCliArgs(["setup", "--nope"])).toThrow(/Unknown setup option/);
  });
});

describe("mergeServerConfig", () => {
  const entry = { command: "npx", args: ["-y", "@tmhs/screencast-mcp"] };
  it("creates a config, and merges into an existing one keeping other servers and keys", () => {
    const fresh = mergeServerConfig(null, "mcpServers", "screencast", entry);
    expect(fresh.status).toBe("added");
    if (fresh.status === "added") expect(JSON.parse(fresh.text)).toEqual({ mcpServers: { screencast: entry } });
    const merged = mergeServerConfig(JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }), "mcpServers", "screencast", entry);
    if (merged.status !== "added") throw new Error(merged.status);
    expect(JSON.parse(merged.text)).toEqual({ theme: "dark", mcpServers: { other: { command: "x" }, screencast: entry } });
  });
  it("leaves identical, different, and unparseable configs alone", () => {
    expect(mergeServerConfig(JSON.stringify({ mcpServers: { screencast: entry } }), "mcpServers", "screencast", entry).status).toBe("unchanged");
    expect(mergeServerConfig(JSON.stringify({ mcpServers: { screencast: { command: "node" } } }), "mcpServers", "screencast", entry).status).toBe("conflict");
    expect(mergeServerConfig(JSON.stringify({ mcpServers: { screencast: { command: "node" } } }), "mcpServers", "screencast", entry, true).status).toBe("added");
    expect(mergeServerConfig("{ // comment\n}", "servers", "screencast", entry).status).toBe("invalid");
    expect(mergeServerConfig("[]", "servers", "screencast", entry).status).toBe("invalid");
    expect(mergeServerConfig(JSON.stringify({ servers: [] }), "servers", "screencast", entry).status).toBe("invalid");
  });
});

describe("helpers", () => {
  it("lineDiff marks added and removed lines", () => {
    expect(lineDiff("a\nb\n", "a\nc\nb\n")).toBe("  a\n+ c\n  b\n");
    expect(lineDiff("", "x\n")).toBe("+ x\n");
    expect(lineDiff("x\n", "y\n")).toBe("+ y\n- x\n");
  });
  it("backupPath stamps the time", () => {
    expect(backupPath("c.json", new Date(2026, 0, 2, 3, 4, 5))).toBe("c.json.bak-20260102-030405");
  });
  it("claudeCodeArgs wraps npx in cmd /c on Windows only", () => {
    expect(claudeCodeArgs("win32")).toEqual(["mcp", "add", "--scope", "user", "screencast", "--", "cmd", "/c", "npx", "-y", "@tmhs/screencast-mcp"]);
    expect(claudeCodeArgs("linux").slice(-3)).toEqual(["npx", "-y", "@tmhs/screencast-mcp"]);
  });
  it("checklist reports FFmpeg, OCR, and the Whisper hint", () => {
    const lines = checklist({ ...healthy, ffmpeg: { found: true, path: null, version: "7.1", major: 7, meetsFfmpeg8: false }, ocr: { available: false, language: null, languages: [] } }, {}, "win32");
    expect(lines.find((l) => /FFmpeg 7.1/.test(l.text))?.state).toBe("warn");
    expect(lines.find((l) => /OCR/.test(l.text))?.state).toBe("warn");
    expect(lines.find((l) => /Whisper/.test(l.text))?.state).toBe("info");
  });
});

describe("runSetup", () => {
  it("prints the checklist and exits 0 on a healthy machine with no clients", async () => {
    const f = fakeDeps({});
    expect(await runSetup(opts(), f.deps)).toBe(0);
    expect(f.text()).toMatch(/\[ok\] {3}FFmpeg 8\.0/);
    expect(f.text()).toMatch(/none found/);
    expect(f.text()).toMatch(/All checks passed/);
  });

  it("on Windows on ARM, points at BtbN's native FFmpeg instead of winget's x64 one (#596)", async () => {
    const report: Partial<DoctorReport> = { ...healthy, ok: false, problems: ["ffmpeg not found"], ffmpeg: { found: false, path: null, version: null, major: null, meetsFfmpeg8: null } };
    const arm = fakeDeps({ report, arch: "arm64", exec: () => ({ code: 0, stdout: "", stderr: "" }) });
    await runSetup(opts(["--yes", "--clients", "none"]), arm.deps);
    expect(arm.execs.some((e) => e.startsWith("winget"))).toBe(false);
    expect(arm.text()).toMatch(/winarm64-gpl[\s\S]*BtbN\/FFmpeg-Builds/);
  });

  it("offers winget when FFmpeg 8 is missing, asks about agreements interactively, and runs with exact args", async () => {
    const report: Partial<DoctorReport> = { ...healthy, ok: false, problems: ["ffmpeg not found"], ffmpeg: { found: false, path: null, version: null, major: null, meetsFfmpeg8: null } };
    const expectedLine = "winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements";
    const expectedPrompt =
      "Install FFmpeg 8 (GPL build by gyan.dev) with winget and accept its source and package agreements?";
    expect(`winget ${WINGET_FFMPEG.join(" ")}`).toBe(expectedLine);
    expect(SETUP_USAGE).toMatch(/--yes, -y[\s\S]*accepts winget source and package agreements/);

    const ask = fakeDeps({ report, confirm: false });
    expect(await runSetup(opts(["--clients", "none"]), ask.deps)).toBe(1);
    expect(ask.prompts).toEqual([expectedPrompt]);
    expect(ask.execs.some((e) => e.startsWith("winget"))).toBe(false);
    expect(ask.text()).toContain(`skipped. Install it yourself: ${expectedLine}`);

    const accepted = fakeDeps({
      report,
      confirm: true,
      exec: (cmd) => (cmd === "winget" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }),
    });
    await runSetup(opts(["--clients", "none"]), accepted.deps);
    expect(accepted.prompts).toEqual([expectedPrompt]);
    expect(accepted.execs).toContain(expectedLine);
    expect(accepted.text()).toContain(`running: ${expectedLine}`);
    expect(accepted.text()).toMatch(/FFmpeg installed/);

    const yes = fakeDeps({ report, exec: (cmd) => (cmd === "winget" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }) });
    await runSetup(opts(["--yes", "--clients", "none"]), yes.deps);
    expect(yes.prompts).toEqual([]);
    expect(yes.execs).toContain(expectedLine);
    expect(yes.text()).toContain(`running: ${expectedLine}`);
    expect(yes.text()).toMatch(/FFmpeg installed/);

    const dry = fakeDeps({ report });
    await runSetup(opts(["--yes", "--dry-run", "--clients", "none"]), dry.deps);
    expect(dry.execs).toEqual([]);
    expect(dry.text()).toContain(`would run: ${expectedLine}`);
  });

  it("--dry-run prints a diff for each detected client and writes nothing", async () => {
    const existing = JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2) + "\n";
    const f = fakeDeps({ files: { [DESKTOP]: existing }, dirs: [join(APPDATA, "Claude"), join(HOME, ".cursor")] });
    await runSetup(opts(["--dry-run"]), f.deps);
    expect(f.files.get(DESKTOP)).toBe(existing);
    expect(f.files.has(CURSOR)).toBe(false);
    expect(f.text()).toMatch(/Claude Desktop: would update/);
    expect(f.text()).toMatch(/\+ +"screencast": \{/);
    expect(f.text()).toMatch(/Cursor: would create/);
    expect(f.text()).not.toMatch(/VS Code/);
  });

  it("--yes merges configs, backs up the original, and adds Claude Code", async () => {
    const existing = JSON.stringify({ servers: { other: { type: "stdio", command: "x" } } });
    const f = fakeDeps({
      files: { [VSCODE]: existing },
      dirs: [join(APPDATA, "Code", "User")],
      exec: (cmd, args) => (cmd === "claude" && args[0] !== "mcp" ? { code: 0, stdout: "2.0.0", stderr: "" } : cmd === "claude" && args[1] === "add" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }),
    });
    expect(await runSetup(opts(["--yes"]), f.deps)).toBe(0);
    const backup = `${VSCODE}.bak-20261031-142233`;
    expect(f.files.get(backup)).toBe(existing);
    expect(JSON.parse(f.files.get(VSCODE) ?? "")).toEqual({
      servers: { other: { type: "stdio", command: "x" }, screencast: { type: "stdio", command: "npx", args: ["-y", "@tmhs/screencast-mcp"] } },
    });
    expect(f.execs).toContain("claude mcp add --scope user screencast -- cmd /c npx -y @tmhs/screencast-mcp");
    expect(f.text()).toMatch(/Claude Code: added/);
  });

  it("asks before writing and skips when the answer is no", async () => {
    const f = fakeDeps({ dirs: [join(HOME, ".cursor")], confirm: false });
    await runSetup(opts(["--clients", "cursor"]), f.deps);
    expect(f.files.has(CURSOR)).toBe(false);
    expect(f.text()).toMatch(/Cursor: skipped/);
    const g = fakeDeps({ dirs: [join(HOME, ".cursor")], confirm: true });
    await runSetup(opts(["--clients", "cursor"]), g.deps);
    expect(g.files.has(CURSOR)).toBe(true);
    expect(g.dirs.has(join(HOME, ".cursor"))).toBe(true);
  });

  it("configures Windsurf and Gemini CLI, keeping Gemini's other settings (#589)", async () => {
    const gemini = join(HOME, ".gemini", "settings.json");
    const windsurf = join(HOME, ".codeium", "windsurf", "mcp_config.json");
    const f = fakeDeps({ files: { [gemini]: JSON.stringify({ theme: "dark" }) }, dirs: [join(HOME, ".gemini"), join(HOME, ".codeium", "windsurf")] });
    await runSetup(opts(["--yes", "--clients", "windsurf,gemini-cli"]), f.deps);
    const npx = { command: "npx", args: ["-y", "@tmhs/screencast-mcp"] };
    expect(JSON.parse(f.files.get(gemini) ?? "")).toEqual({ theme: "dark", mcpServers: { screencast: npx } });
    expect(JSON.parse(f.files.get(windsurf) ?? "")).toEqual({ mcpServers: { screencast: npx } });
  });

  it("keeps a different existing entry unless --force", async () => {
    const mine = JSON.stringify({ mcpServers: { screencast: { command: "node", args: ["dist/index.js"] } } });
    const f = fakeDeps({ files: { [CURSOR]: mine } });
    await runSetup(opts(["--yes", "--clients", "cursor"]), f.deps);
    expect(f.files.get(CURSOR)).toBe(mine);
    expect(f.text()).toMatch(/different "screencast" entry; kept it/);
  });

  it("leaves a config it cannot parse (JSONC) alone: no write, no backup (#407)", async () => {
    const commented = ["{", "  // my servers", '  "servers": {}', "}", ""].join("\n");
    const f = fakeDeps({ files: { [VSCODE]: commented } });
    await runSetup(opts(["--yes", "--clients", "vscode"]), f.deps);
    expect(f.files.get(VSCODE)).toBe(commented);
    expect([...f.files.keys()].some((k) => k.includes(".bak-"))).toBe(false);
    expect(f.text()).toMatch(/VS Code: left .* alone/);
  });

  it("does not rewrite a config that already has the same entry (#407)", async () => {
    const f = fakeDeps({ dirs: [join(HOME, ".cursor")] });
    await runSetup(opts(["--yes", "--clients", "cursor"]), f.deps);
    const written = f.files.get(CURSOR);
    expect(written).toBeDefined();
    const g = fakeDeps({ files: { [CURSOR]: written! } });
    let writes = 0;
    const write = g.deps.fs.writeFile;
    g.deps.fs.writeFile = (p, t) => {
      writes++;
      write(p, t);
    };
    await runSetup(opts(["--yes", "--clients", "cursor"]), g.deps);
    expect(writes).toBe(0);
    expect(g.text()).toMatch(/Cursor: already configured/);
  });

  it("reports a config it cannot read, and writes nothing (#407)", async () => {
    const f = fakeDeps({ files: { [CURSOR]: "{}" } });
    f.deps.fs.readFile = () => {
      throw new Error("EACCES");
    };
    await runSetup(opts(["--yes", "--clients", "cursor"]), f.deps);
    expect(f.files.get(CURSOR)).toBe("{}");
    expect(f.text()).toMatch(/Cursor: could not read .*EACCES/);
  });

  it("reports a config it cannot write (#407)", async () => {
    const f = fakeDeps({ dirs: [join(HOME, ".cursor")] });
    f.deps.fs.writeFile = () => {
      throw new Error("EPERM");
    };
    await runSetup(opts(["--yes", "--clients", "cursor"]), f.deps);
    expect(f.files.has(CURSOR)).toBe(false);
    expect(f.text()).toMatch(/Cursor: could not write .*EPERM/);
  });

  it("--test records a clip and opens the GIF", async () => {
    const f = fakeDeps({});
    expect(await runSetup(opts(["--test", "--clients", "none"]), f.deps)).toBe(0);
    expect(f.clips()).toBe(1);
    expect(f.opened).toEqual(["C:/rec/test.gif"]);
    const dry = fakeDeps({});
    await runSetup(opts(["--test", "--dry-run", "--clients", "none"]), dry.deps);
    expect(dry.clips()).toBe(0);
  });
});

// setup.ts writes the client entries; scripts/build-docs-pages.mjs types the
// same ones out for docs/connect.html. Nothing shared them, so this holds the
// page to what the wizard would write (#501).
describe("docs/connect.html shows the entries setup writes", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { jsonClients, SERVER_NAME } = await import("../setup.js");
  const page = readFileSync(fileURLToPath(new URL("../../docs/connect.html", import.meta.url)), "utf8")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

  it("has each JSON client's config block, key and entry", () => {
    for (const c of jsonClients({ env: {}, home: "C:\\Users\\me" })) {
      expect(page, c.name).toContain(JSON.stringify({ [c.key]: { [SERVER_NAME]: c.entry } }, null, 2));
    }
  });
  it("has the Claude Code command, without the wizard's --scope", () => {
    const args = claudeCodeArgs("win32").filter((a, i, all) => a !== "--scope" && all[i - 1] !== "--scope");
    expect(page).toContain(`claude ${args.join(" ")}`);
  });
});
