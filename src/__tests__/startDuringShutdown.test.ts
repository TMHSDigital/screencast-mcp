/** A start_recording whose consent is answered after shutdown began starts
 * no capture. Monitors and ffmpeg are faked; spawn only counts calls. */
import { it, expect, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const spawned = vi.hoisted(() => ({ n: 0 }));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: () => {
    spawned.n++;
    const child = Object.assign(new EventEmitter(), {
      pid: 99999, exitCode: null, signalCode: null, stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end() {} }),
      kill: () => true,
    });
    setTimeout(() => {
      (child as unknown as { exitCode: number }).exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
    }, 10);
    return child;
  },
}));
vi.mock("../utils/monitors.js", async (orig) => ({
  ...(await orig<typeof import("../utils/monitors.js")>()),
  getMonitors: async () => [{ index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true }],
}));
vi.mock("../utils/ffmpeg.js", async (orig) => ({
  ...(await orig<typeof import("../utils/ffmpeg.js")>()),
  requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }),
}));

const home = mkdtempSync(join(tmpdir(), "sc-start-shutdown-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

// The first createServer imports every tool module: slow under a loaded full run (#605).
it("does not spawn a capture once shutdown has begun during its consent", { timeout: 30_000 }, async () => {
  const { createServer } = await import("../server.js");
  const { markShuttingDown } = await import("../context.js");
  const client = new Client({ name: "asker", version: "0.0.0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async () => {
    markShuttingDown(); // the server's shutdown starts while the user is asked
    return { action: "accept", content: {} };
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createServer().connect(s);
  await client.connect(c);
  try {
    const res = await client.callTool({ name: "start_recording", arguments: { target: "full", backend: "gdigrab" } });
    const text = JSON.stringify(res.content);
    expect(res.isError).toBe(true);
    expect(text).toMatch(/shutting down/);
    expect(spawned.n).toBe(0);
  } finally {
    await client.close();
  }
});
