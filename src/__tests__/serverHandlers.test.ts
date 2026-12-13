/** #581: the crash, pipe and signal handlers stop the captures through shutdown. */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { installServerHandlers } from "../serverLifecycle.js";

function wire() {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const shutdown = vi.fn();
  const lines: string[] = [];
  installServerHandlers({ proc: proc as never, stdout: stdout as never, shutdown, log: (t) => void lines.push(t) });
  return { proc, stdout, shutdown, lines };
}

describe("installServerHandlers (#581)", () => {
  it("an uncaught exception stops the captures and exits 1, with the stack logged", () => {
    const w = wire();
    w.proc.emit("uncaughtException", new Error("boom"));
    expect(w.shutdown).toHaveBeenCalledWith("uncaught exception", 1);
    expect(w.lines.join("")).toMatch(/Uncaught exception: Error: boom/);
  });

  it("a closed client pipe shuts down; EPIPE is not logged, other errors are", () => {
    const w = wire();
    w.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(w.shutdown).toHaveBeenCalledWith("client pipe closed");
    expect(w.lines).toEqual([]);
    w.stdout.emit("error", Object.assign(new Error("other"), { code: "EIO" }));
    expect(w.lines.join("")).toMatch(/stdout error: other/);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"])("%s shuts down with its name", (sig) => {
    const w = wire();
    w.proc.emit(sig);
    expect(w.shutdown).toHaveBeenCalledWith(sig);
  });

  it("an unhandled rejection is logged without shutting down", () => {
    const w = wire();
    w.proc.emit("unhandledRejection", new Error("late"));
    expect(w.shutdown).not.toHaveBeenCalled();
    expect(w.lines.join("")).toMatch(/Unhandled rejection: Error: late/);
  });
});
