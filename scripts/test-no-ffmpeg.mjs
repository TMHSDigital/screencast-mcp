#!/usr/bin/env node
// `npm run test:package` (#558): the test suite as the package and publish
// jobs run it, with no ffmpeg or ffprobe to find. Every PATH folder that
// holds either is dropped and FFMPEG_PATH/FFPROBE_PATH are unset, so a test
// that quietly needs ffmpeg fails here, before the push, instead of turning
// main red. Extra arguments go to vitest (a file filter, -t "name").
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
const holdsFfmpeg = (dir) => ["ffmpeg", "ffprobe"].some((bin) => exts.some((ext) => existsSync(join(dir, bin + ext))));

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const dirs = (process.env[pathKey] ?? "").split(delimiter).filter(Boolean);
const kept = dirs.filter((d) => !holdsFfmpeg(d));
const dropped = dirs.filter((d) => holdsFfmpeg(d));

const env = { ...process.env, [pathKey]: kept.join(delimiter) };
delete env.FFMPEG_PATH;
delete env.FFPROBE_PATH;
delete env.REQUIRE_FFMPEG;

if (dropped.length > 0) process.stderr.write(`test:package: hiding ffmpeg in ${dropped.join(", ")}\n`);
const vitest = join("node_modules", "vitest", "vitest.mjs");
const res = spawnSync(process.execPath, [vitest, "run", ...process.argv.slice(2)], { stdio: "inherit", env });
process.exit(res.status ?? 1);
