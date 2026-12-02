/**
 * The window pin lifecycle (#397): pinWindow's flag file and watcher
 * handshake, sweepStalePins' boot sweep, and holdPin/captureReport. The
 * watcher process, PowerShell and the liveness check are faked, so this runs
 * on any OS.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  unref = vi.fn();
}

let child: FakeChild;
const spawnMock = vi.fn(() => child);
const runPowerShell = vi.fn(async (_script: string, _what: string) => "");
const alive = new Set<number>();

vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => (spawnMock as (...a: unknown[]) => FakeChild)(...args),
}));
vi.mock("../utils/powershell.js", async (orig) => ({
  ...(await orig<typeof import("../utils/powershell.js")>()),
  runPowerShell: (script: string, what: string) => runPowerShell(script, what),
}));
vi.mock("../utils/processes.js", async (orig) => ({
  ...(await orig<typeof import("../utils/processes.js")>()),
  isAlive: (pid: number) => alive.has(pid),
}));

const home = mkdtempSync(join(tmpdir(), "sc-pin-"));
const prevHome = process.env.SCREENCAST_HOME;
process.env.SCREENCAST_HOME = home;

const { pinWindow, sweepStalePins, pinDir, unpinScript } = await import("../utils/windowControl.js");
const { holdPin, captureReport } = await import("../utils/resolveTarget.js");

const flags = (): string[] => (existsSync(pinDir()) ? readdirSync(pinDir()) : []);

beforeEach(() => {
  child = new FakeChild();
  spawnMock.mockClear();
  runPowerShell.mockReset();
  runPowerShell.mockResolvedValue("");
  alive.clear();
  rmSync(pinDir(), { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.SCREENCAST_HOME;
  else process.env.SCREENCAST_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe("pinWindow (#397)", () => {
  it("resolves on 'pinned' with the flag in place; release() removes it and is idempotent", async () => {
    const p = pinWindow(42);
    expect(flags()).toHaveLength(1);
    expect(flags()[0]).toMatch(new RegExp(`^42-${process.pid}-[a-z0-9]+\\.pin$`));
    child.stdout.emit("data", Buffer.from("pinned\n"));
    const pin = await p;
    expect(flags()).toHaveLength(1);
    expect(child.unref).toHaveBeenCalled();
    pin.release();
    expect(flags()).toHaveLength(0);
    expect(() => pin.release()).not.toThrow();
  });

  it("drops the flag before resolving when the window was already on top", async () => {
    const p = pinWindow(43);
    child.stdout.emit("data", Buffer.from("already\n"));
    await p;
    expect(flags()).toHaveLength(0);
  });

  it("handles output split across chunks", async () => {
    const p = pinWindow(44);
    child.stdout.emit("data", Buffer.from("pin"));
    child.stdout.emit("data", Buffer.from("ned\n"));
    await p;
    expect(flags()).toHaveLength(1);
  });

  it("drops the flag when the watcher fails to start", async () => {
    const p = pinWindow(45);
    child.emit("error", new Error("spawn powershell ENOENT"));
    await p;
    expect(flags()).toHaveLength(0);
  });

  it("resolves when the watcher exits without output", async () => {
    const p = pinWindow(46);
    child.emit("exit", 1);
    const pin = await p;
    pin.release();
    expect(flags()).toHaveLength(0);
  });

  it("resolves after timeoutMs when the watcher says nothing", async () => {
    vi.useFakeTimers();
    let settled = false;
    const p = pinWindow(47, 5_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(true);
    expect(child.stdout.destroy).toHaveBeenCalled();
  });
});

describe("sweepStalePins (#397)", () => {
  const deadPid = 999_991;
  const livePid = 999_992;

  function seed(names: string[]): void {
    mkdirSync(pinDir(), { recursive: true });
    for (const n of names) writeFileSync(join(pinDir(), n), "");
  }

  it("returns 0 when there is no pin folder", async () => {
    expect(await sweepStalePins()).toBe(0);
    expect(runPowerShell).not.toHaveBeenCalled();
  });

  it("removes and unpins only flags whose server is dead", async () => {
    alive.add(livePid);
    const dead = `7-${deadPid}-a.pin`;
    const live = `8-${livePid}-b.pin`;
    const mine = `9-${process.pid}-c.pin`;
    const junk = "not-a-pin.txt";
    seed([dead, live, mine, junk]);
    expect(await sweepStalePins()).toBe(1);
    expect(flags().sort()).toEqual([junk, live, mine].sort());
    expect(runPowerShell).toHaveBeenCalledTimes(1);
    expect(runPowerShell.mock.calls[0]?.[0]).toBe(unpinScript(7));
  });

  it("counts only successful unpins, but removes every stale flag", async () => {
    seed([`10-${deadPid}-a.pin`, `11-${deadPid}-b.pin`]);
    runPowerShell.mockRejectedValueOnce(new Error("window gone")).mockResolvedValueOnce("");
    expect(await sweepStalePins()).toBe(1);
    expect(flags()).toEqual([]);
  });
});

describe("holdPin and captureReport (#397)", () => {
  const prep = (pin: boolean, restored = false) => ({
    resolved: {
      target: { kind: "region" as const, x: 0, y: 0, w: 10, h: 10 },
      monitors: [],
      window: { x: 0, y: 0, width: 10, height: 10, title: "w", hwnd: 77 },
    },
    backend: "gdigrab" as const,
    pin,
    restored,
  });

  it("pins the window when the plan says so", async () => {
    const p = holdPin(prep(true) as never);
    child.stdout.emit("data", Buffer.from("pinned\n"));
    const pin = await p;
    expect(pin).not.toBeNull();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(flags()[0]).toMatch(/^77-/);
    pin?.release();
  });

  it("does nothing when the plan has no pin", async () => {
    expect(await holdPin(prep(false) as never)).toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("reports alwaysOnTop and restoredWindow", () => {
    expect(captureReport(prep(true, true) as never)).toEqual({ alwaysOnTop: true, restoredWindow: true });
    expect(captureReport(prep(false) as never)).toEqual({});
  });
});
