/** The server warns at startup about a consent setting it does not know. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "sc-consent-start-"));
process.env.SCREENCAST_HOME = home;
const saved = process.env.SCREENCAST_CONFIRM_CAPTURE;
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.SCREENCAST_CONFIRM_CAPTURE;
  else process.env.SCREENCAST_CONFIRM_CAPTURE = saved;
});

describe("SCREENCAST_CONFIRM_CAPTURE at startup", () => {
  it("warns about an unknown value and says captures will ask", async () => {
    const { createServer } = await import("../server.js");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.SCREENCAST_CONFIRM_CAPTURE = "required";
    createServer();
    expect(spy.mock.calls.flat().join("\n")).toMatch(/SCREENCAST_CONFIRM_CAPTURE="required".*every capture will ask first/);
    spy.mockClear();
    process.env.SCREENCAST_CONFIRM_CAPTURE = "Always";
    createServer();
    expect(spy.mock.calls.flat().join("\n")).not.toMatch(/CONFIRM_CAPTURE/);
    rmSync(home, { recursive: true, force: true });
  });
});
