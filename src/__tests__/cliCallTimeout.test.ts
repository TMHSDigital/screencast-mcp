/** The CLI's tool calls outlast the MCP SDK's 60 s request default (#555). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { CLI_CALL_OPTIONS, connect } from "../cli.js";

const home = mkdtempSync(join(tmpdir(), "sc-cli-timeout-"));
process.env.SCREENCAST_HOME = home;
afterEach(() => vi.restoreAllMocks());

describe("CLI tool calls", () => {
  it("use a long timeout that progress resets, not the SDK default", async () => {
    expect(CLI_CALL_OPTIONS.timeout).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MSEC * 60);
    expect(CLI_CALL_OPTIONS.resetTimeoutOnProgress).toBe(true);
    expect(typeof CLI_CALL_OPTIONS.onprogress).toBe("function");
    const spy = vi.spyOn(Client.prototype, "callTool");
    const client = await connect();
    try {
      await client.call("list_sessions", {});
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0]![2]).toBe(CLI_CALL_OPTIONS);
    } finally {
      await client.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
