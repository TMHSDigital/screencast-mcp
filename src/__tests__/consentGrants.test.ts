/**
 * Still-capture grants (#522): expiry, per-connection scope, what doctor
 * lists, and what a grant is keyed on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { activeGrants, confirmCapture, CONFIRM_CAPTURE_ENV, GRANT_MS } from "../utils/consent.js";
import { grantScope } from "../utils/resolveTarget.js";

/** A server whose client can ask, answering with `allow`. */
function fakeServer(allow?: string) {
  const elicitInput = vi.fn(async () => ({ action: "accept", content: allow ? { allow } : {} }));
  const server = { server: { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput } } as unknown as McpServer;
  return { server, elicitInput };
}
const SCOPE = { key: "hwnd:7", label: 'window "Editor"' };

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env[CONFIRM_CAPTURE_ENV];
});

describe("capture grants (#522)", () => {
  it("a 5-minute grant answers until it expires, then asks again", async () => {
    const { server, elicitInput } = fakeServer("5m");
    const t0 = 1_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(t0);
    await confirmCapture(server, "Take a screenshot?", undefined, SCOPE);
    await confirmCapture(server, "Take a screenshot?", undefined, SCOPE);
    expect(elicitInput).toHaveBeenCalledTimes(1);
    expect(activeGrants(server, t0)).toEqual([{ target: 'window "Editor"', until: new Date(t0 + GRANT_MS).toISOString() }]);
    now.mockReturnValue(t0 + GRANT_MS);
    expect(activeGrants(server, t0 + GRANT_MS)).toEqual([]);
    await confirmCapture(server, "Take a screenshot?", undefined, SCOPE);
    expect(elicitInput).toHaveBeenCalledTimes(2);
  });

  it("a grant belongs to one connection and one target", async () => {
    const a = fakeServer("session");
    const b = fakeServer("session");
    await confirmCapture(a.server, "?", undefined, SCOPE);
    expect(activeGrants(a.server)).toEqual([{ target: 'window "Editor"', until: "end of session" }]);
    await confirmCapture(b.server, "?", undefined, SCOPE);
    await confirmCapture(a.server, "?", undefined, { key: "hwnd:8", label: "other" });
    expect(b.elicitInput).toHaveBeenCalledTimes(1);
    expect(a.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("no grant without a scope or in always mode", async () => {
    const { server, elicitInput } = fakeServer("session");
    await confirmCapture(server, "Record?");
    process.env[CONFIRM_CAPTURE_ENV] = "always";
    await confirmCapture(server, "?", undefined, SCOPE);
    expect(activeGrants(server)).toEqual([]);
    expect(elicitInput).toHaveBeenCalledTimes(2);
  });

  it("keys a grant on the window handle or the resolved rectangle, not the query", () => {
    const win = { title: "Editor", matchedTitle: "notes - Editor", hwnd: 42 } as never;
    const region = { kind: "region", x: 0, y: 0, w: 10, h: 10 } as const;
    expect(grantScope("window:no", { target: region, monitors: [], window: win })).toEqual({ key: "hwnd:42", label: 'window "notes - Editor"' });
    expect(grantScope("window:x", { target: region, monitors: [], window: { matchedTitle: "x" } as never })).toBeUndefined();
    expect(grantScope("region:0,0,10,10", { target: region, monitors: [] })?.key).toBe("region:0,0,10,10");
    expect(grantScope("full", { target: { kind: "full" }, monitors: [] })?.key).toBe("full");
  });
});
