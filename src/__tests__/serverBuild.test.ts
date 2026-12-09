/** Building the server does not need a usable SCREENCAST_HOME (#489): the
 * registry is first touched when a client initializes, and a failure there
 * only turns resource change notifications off. */
import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const dir = mkdtempSync(join(tmpdir(), "sc-build-"));
// A file where the home folder should be: nothing can be created under it.
const notAFolder = join(dir, "home.txt");
writeFileSync(notAFolder, "not a folder");
process.env.SCREENCAST_HOME = notAFolder;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("createServer with an unusable SCREENCAST_HOME (#489)", () => {
  it("builds, answers initialize and tools/list, and says notifications are off", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => (writes.push(String(s)), true));
    try {
      const { createServer } = await import("../server.js");
      const server = createServer();
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new Client({ name: "build-test", version: "0.0.0" });
      await client.connect(clientSide);
      expect((await client.listTools()).tools.length).toBeGreaterThan(10);
      await vi.waitFor(() => expect(writes.join("")).toMatch(/Resource change notifications are off: /));
      await client.close();
    } finally {
      spy.mockRestore();
    }
  }, 30_000); // the first connect imports every tool module, slow under a loaded full run
});
