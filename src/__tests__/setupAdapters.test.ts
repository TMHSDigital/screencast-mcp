/** #605: setup's real download and process adapters. */
import { describe, it, expect, afterAll } from "vitest";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { downloadReal, execReal } from "../setup.js";

const dir = mkdtempSync(join(tmpdir(), "sc-setup-adapters-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("downloadReal (#605)", () => {
  it("writes the exact bytes with their SHA-256, and rejects an HTTP error", async () => {
    const body = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
    const server = createServer((req, res) => {
      if (req.url === "/model.bin") res.end(body);
      else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const dest = join(dir, "model.bin");
      const got = await downloadReal(`${base}/model.bin`, dest);
      expect(got).toEqual({ bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") });
      expect(readFileSync(dest).equals(body)).toBe(true);
      await expect(downloadReal(`${base}/missing`, join(dir, "x"))).rejects.toThrow(/HTTP 404/);
    } finally {
      server.close();
    }
  });
});

describe.runIf(process.platform === "win32")("execReal on Windows (#605)", () => {
  it("runs a .cmd shim with its arguments and maps a missing program to 127", async () => {
    const shim = join(dir, "echoargs.cmd");
    writeFileSync(shim, "@echo off\r\necho [%~1] [%~2]\r\n");
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir};${prevPath}`;
    try {
      const run = execReal("win32");
      const ok = await run("echoargs", ["alpha", "beta"]);
      expect(ok.code).toBe(0);
      expect(ok.stdout.trim()).toBe("[alpha] [beta]");
      // The shell line refuses words cmd.exe would split or expand.
      await expect(run("echoargs", ["a b"])).rejects.toThrow(/Not a plain word/);
      const missing = await run("no-such-program-605", []);
      expect(missing.code).toBe(127);
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
