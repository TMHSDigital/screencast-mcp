#!/usr/bin/env node
/**
 * screencast-mcp - a Windows-first MCP server for screen recording, frame
 * sampling ("watching" footage), and ffmpeg edits.
 *
 * Transport: stdio. ffmpeg/ffprobe are external dependencies detected per call.
 * Capture is always explicit (a tool call) and never auto-fires - a recording
 * can contain anything on screen, including secrets. See the threat model
 * on the docs site (docs/index.html#threat-model).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { isCliInvocation, runCli } from "./cli.js";
import { getStore } from "./context.js";
import { createServer } from "./server.js";
import { installServerHandlers, reconcileBoot, shutdown } from "./serverLifecycle.js";
import { startRetention } from "./utils/retention.js";
import { replayDirNames } from "./utils/replay.js";
import { errorMessage } from "./utils/errors.js";

async function main(): Promise<void> {
  // Built here, not at module load, so the CLI never constructs it (#289).
  const server = createServer();
  installServerHandlers();

  // What existed at boot, before any call can start a recording: reaping and
  // replay cleanup touch only these, so they can run after connecting (#358).
  let bootIds: Set<string> | null = null;
  try {
    bootIds = getStore().liveIds();
  } catch (err) {
    process.stderr.write(`Orphan reaping skipped: ${errorMessage(err)}\n`);
  }
  const bootReplayDirs = new Set(replayDirNames());
  const transport = new StdioServerTransport();
  await server.connect(transport);
  void reconcileBoot(bootIds, bootReplayDirs);

  // After connecting, in the background: frames/ can hold tens of thousands
  // of files, and walking them must not delay the client's initialize (#294).
  // Then daily, for a server left running for days (#413).
  startRetention();

  // Without this, a client that disconnects mid-recording leaves the server
  // and its ffmpeg child running (the child's pipes keep the event loop
  // alive), so the screen keeps being recorded (#76). stdin EOF is the stdio
  // transport's disconnect signal; signals cover a client that kills us.
  process.stdin.on("end", () => void shutdown("client disconnected"));
  process.stdin.on("close", () => void shutdown("client disconnected"));
  server.server.onclose = () => void shutdown("transport closed");
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
}

const fatal = (error: unknown): void => {
  process.stderr.write(
    `Fatal error: ${errorMessage(error)}\n`,
  );
  process.exit(1);
};

// `screencast-mcp record -- <cmd>` and friends run the headless CLI (#179);
// no arguments (the way every MCP client starts it) is the stdio server.
const argv = process.argv.slice(2);
if (isCliInvocation(argv)) {
  // Output piped into something that closes early (`| head`) must not crash
  // the CLI before it stops its recording and returns its own exit code.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") process.stderr.write(`stdout error: ${err.message}\n`);
  });
  runCli(argv).then((code) => process.exit(code), fatal);
} else {
  main().catch(fatal);
}
