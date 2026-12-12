/**
 * Files written beside an output (an .srt, a markers file, a report's files)
 * obey the output's own guard: replaced only with overwrite, and never outside
 * SCREENCAST_HOME when no allowed folders are known.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { assertReplaceAllowed } from "../utils/paths.js";
import { binaryWorks, runFfmpeg } from "../utils/ffmpeg.js";

const root = mkdtempSync(join(tmpdir(), "sc-derived-"));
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
  client = new Client({ name: "derived-test", version: "0" });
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

describe("assertReplaceAllowed", () => {
  it("lets a new path through, and an existing one only with overwrite", () => {
    expect(() => assertReplaceAllowed(join(home, "new.srt"))).not.toThrow();
    const there = join(home, "there.srt");
    writeFileSync(there, "x");
    expect(() => assertReplaceAllowed(there)).toThrow(/already exists/);
    expect(() => assertReplaceAllowed(there, true)).not.toThrow();
  });

  it("never replaces outside SCREENCAST_HOME unless that folder is allowed", () => {
    const there = join(outside, "talk.srt");
    writeFileSync(there, "x");
    expect(() => assertReplaceAllowed(there, true)).toThrow(/Refusing to replace/);
    process.env.SCREENCAST_ALLOWED_DIRS = outside;
    expect(() => assertReplaceAllowed(there, true)).not.toThrow();
  });
});

const AVAILABLE = binaryWorks(process.env.FFMPEG_PATH || "ffmpeg") && binaryWorks(process.env.FFPROBE_PATH || "ffprobe");

describe.skipIf(!AVAILABLE)("tools that write beside their output", { timeout: 120_000 }, () => {
  const clip = join(home, "clip.mp4");
  const srt = join(home, "clip.srt");
  beforeAll(async () => {
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=10:d=4", "-f", "lavfi", "-i", "sine=d=4", "-shortest", "-c:v", "libx264", "-c:a", "aac", clip]);
    writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\nhello\n\n2\n00:00:01,000 --> 00:00:02,000\nremove me\n\n3\n00:00:02,000 --> 00:00:04,000\nbye\n");
  });

  it("cut_by_transcript does not replace an .srt outside SCREENCAST_HOME", async () => {
    const theirs = join(outside, "talk.srt");
    writeFileSync(theirs, "their subtitles");
    const r = await call("cut_by_transcript", { input: clip, srt, remove: [2], output: join(outside, "talk.mp4"), overwrite: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Refusing to replace");
    expect(readFileSync(theirs, "utf8")).toBe("their subtitles");
  });

});
