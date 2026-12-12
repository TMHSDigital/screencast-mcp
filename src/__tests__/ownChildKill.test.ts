/** A wedged capture this server spawned is ended by its own pid, whatever pid
 * the registry file holds by then. killPid is faked; nothing is killed. */
import { it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

const killed = vi.hoisted(() => [] as number[]);
vi.mock("../utils/sessions.js", async (orig) => ({ ...(await orig<object>()), killPid: (pid: number) => void killed.push(pid) }));
vi.mock("../utils/ffmpeg.js", async (orig) => ({ ...(await orig<object>()), requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }) }));
const { SessionStore } = await import("../utils/sessions.js");
const { stopSession } = await import("../utils/lifecycle.js");

it("kills the child it spawned, not the pid the registry file now holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-ownkill-"));
  const reg = join(dir, "sessions.json");
  const store = new SessionStore(reg);
  store.load();
  // A recorder that ignores 'q' (wedged) and whose real pid is 4242.
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null, signalCode: null, stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end() { this.writable = false; } }),
  });
  const out = join(dir, "rec.mp4");
  writeFileSync(out, "x");
  store.create({ id: "rec-own", target: "full", outputPath: out, fps: 30, quality: "standard", pid: 4242, status: "recording", startedAt: new Date().toISOString(), backend: "gdigrab" });
  store.attachChild("rec-own", child as unknown as ChildProcess);
  // The registry file now names another live process.
  const disk = JSON.parse(readFileSync(reg, "utf8"));
  disk[0].pid = process.pid;
  writeFileSync(reg, JSON.stringify(disk));
  const record = store.get("rec-own")!;
  await stopSession(store, record, { reason: "stopped", probe: async () => null, gracefulMs: 50 }).catch((e: Error) => e);
  expect(record.pid).toBe(process.pid);
  expect(killed).toContain(4242);
  expect(killed).not.toContain(process.pid);
  rmSync(dir, { recursive: true, force: true });
});
