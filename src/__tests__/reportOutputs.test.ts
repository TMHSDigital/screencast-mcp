/**
 * transcribe writes only an .srt, and a report or guide folder's files are
 * replaced only where a single output could be.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { binaryWorks, runFfmpeg } from "../utils/ffmpeg.js";

const root = mkdtempSync(join(tmpdir(), "sc-report-out-"));
const home = join(root, "home");
const outside = join(root, "project");
mkdirSync(home);
mkdirSync(outside);
process.env.SCREENCAST_HOME = home;
const savedAllowed = process.env.SCREENCAST_ALLOWED_DIRS;
delete process.env.SCREENCAST_ALLOWED_DIRS;
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "report-out-test", version: "0" });
  await client.connect(b);
});
afterEach(() => {
  delete process.env.SCREENCAST_ALLOWED_DIRS;
});
afterAll(async () => {
  await client?.close();
  if (savedAllowed !== undefined) process.env.SCREENCAST_ALLOWED_DIRS = savedAllowed;
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return {
    isError: res.isError === true,
    text: (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n"),
  };
}

describe("transcribe", () => {
  it("writes only an .srt", async () => {
    const r = await call("transcribe", { input: join(home, "a.mp4"), output: join(home, "hooks", "pre-commit") });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("output must end in .srt");
  });
});

const AVAILABLE = binaryWorks(process.env.FFMPEG_PATH || "ffmpeg") && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("report folders", { timeout: 120_000 }, () => {
  const clip = join(home, "clip.mp4");
  beforeAll(async () => {
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=10:d=4", "-f", "lavfi", "-i", "sine=d=4", "-shortest", "-c:v", "libx264", "-c:a", "aac", clip]);
  });

  it("bug_report does not replace a report outside SCREENCAST_HOME", async () => {
    const dir = join(outside, "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.md"), "their notes");
    const r = await call("bug_report", { input: clip, outputDir: dir, overwrite: true, gif: false, redact: false });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Refusing to replace");
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("their notes");
  });
});
