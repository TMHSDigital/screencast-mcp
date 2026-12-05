#!/usr/bin/env node
/**
 * Build a one-click Claude Desktop bundle (.mcpb) for the current version
 * (#127). Run after `npm run build`:
 *
 *   node scripts/build-mcpb.mjs [outDir]     (default outDir: ./mcpb-out)
 *
 * It stages the same files the npm package ships (package.json, dist/, assets/,
 * README, LICENSE) plus production node_modules, writes manifest.json from
 * package.json and mcp-tools.json (so the version and tool list never drift),
 * and packs it with the pinned @anthropic-ai/mcpb CLI. It also writes an
 * unversioned screencast-mcp.mcpb copy, which the release attaches so
 * releases/latest/download/screencast-mcp.mcpb is a stable link.
 */
import { execFileSync, execSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "./mcpb-manifest.mjs";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outDir = resolve(process.argv[2] ?? join(root, "mcpb-out"));
const stage = join(outDir, "stage");
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** Run npm/npx. On Windows the .cmd shims need a shell, and Node 24
 * deprecates an args array with shell: true (DEP0190, #489), which also
 * leaves a path with a space unquoted: build one quoted line instead. */
function run(cmd, args, opts) {
  if (process.platform !== "win32") return execFileSync(cmd, args, opts);
  const quote = (a) => (/[\s&|<>^()]/.test(a) ? `"${a}"` : a);
  if (args.some((a) => a.includes('"'))) throw new Error(`An argument has a double quote: ${args.join(" ")}`);
  return execSync([cmd, ...args].map(quote).join(" "), opts);
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tools = JSON.parse(readFileSync(join(root, "mcp-tools.json"), "utf8"));
if (!existsSync(join(root, "dist", "index.js"))) {
  throw new Error("dist/index.js is missing: run `npm run build` first.");
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const entry of ["package.json", "package-lock.json", "dist", "assets", "README.md", "LICENSE"]) {
  cpSync(join(root, entry), join(stage, entry), { recursive: true });
}
writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(pkg, tools), null, 2));
// Production dependencies only; no install scripts run.
run(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: stage, stdio: "inherit" });
rmSync(join(stage, "package-lock.json"));

const bundle = join(outDir, `screencast-mcp-${pkg.version}.mcpb`);
run(npx, ["--yes", MCPB_CLI, "validate", join(stage, "manifest.json")], { stdio: "inherit" });
run(npx, ["--yes", MCPB_CLI, "pack", stage, bundle], { stdio: "inherit" });
// An unversioned copy gives a stable link (#216):
// https://github.com/TMHSDigital/screencast-mcp/releases/latest/download/screencast-mcp.mcpb
const stable = join(outDir, "screencast-mcp.mcpb");
copyFileSync(bundle, stable);
console.log(`\nBuilt ${bundle}\nand ${stable}`);
