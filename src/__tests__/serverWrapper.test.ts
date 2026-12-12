/**
 * The server wraps every tool's handler once (#500): whatever a handler
 * throws, sync or async, comes back as an error result with its message and
 * hint. Tool handlers rely on this instead of each carrying a try/catch.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { captureRegisteredTools } from "../server.js";
import { okResponse, ScreencastError } from "../utils/errors.js";

describe("the tool handler wrapper (#500)", () => {
  let client: Client;
  let server: McpServer;

  beforeAll(async () => {
    server = new McpServer({ name: "wrapper-test", version: "0" });
    const tools = captureRegisteredTools(server);
    const inputSchema = { how: z.string(), input: z.string().optional() };
    server.registerTool("probe", { description: "Throws the way it is told to.", inputSchema }, async (args) => {
      if (args.how === "sync") throw new ScreencastError("No such window.", "Run list_targets first.");
      await Promise.resolve();
      if (args.how === "async") throw new ScreencastError("ffmpeg failed (exit 1)");
      if (args.how === "plain") throw new Error("a plain error");
      if (args.how === "string") throw "not even an Error";
      return okResponse({ ok: true });
    });
    expect([...tools.keys()]).toEqual(["probe"]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "wrapper-test", version: "0" });
    await client.connect(b);
  });
  afterAll(async () => {
    await client.close();
    await server.close();
  });

  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "probe", arguments: args });
    return { isError: res.isError === true, text: (res.content as Array<{ text?: string }>).map((c) => c.text).join("\n") };
  };

  it("turns a thrown ScreencastError into an error result with its hint, thrown before or after an await", async () => {
    expect(await call({ how: "sync" })).toEqual({ isError: true, text: "No such window.\n\nRun list_targets first." });
    expect(await call({ how: "async" })).toEqual({ isError: true, text: "ffmpeg failed (exit 1)" });
  });

  it("does the same for a plain Error and for a thrown value that is not one", async () => {
    expect(await call({ how: "plain" })).toEqual({ isError: true, text: "a plain error" });
    const odd = await call({ how: "string" });
    expect(odd.isError).toBe(true);
    expect(odd.text).toContain("not even an Error");
  });

  it("writes the stack of an unexpected error to stderr with the tool's name, not of a refusal (#569)", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await call({ how: "plain" });
      await call({ how: "sync" });
    } finally {
      spy.mockRestore();
    }
    const logged = writes.join("");
    expect(logged).toContain("unexpected error in probe");
    expect(logged).toMatch(/a plain error\s+at /);
    expect(logged).not.toContain("No such window");
  });

  it("leaves a handler that returns alone, and still checks path arguments first", async () => {
    const ok = await call({ how: "ok" });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toEqual({ ok: true });
    // A network path is refused before the handler runs.
    const unc = await call({ how: "ok", input: "\\\\server\\share\\clip.mp4" });
    expect(unc.isError).toBe(true);
  });
});
