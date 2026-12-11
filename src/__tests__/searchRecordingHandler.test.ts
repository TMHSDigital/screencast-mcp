/**
 * search_recording through the MCP handler (#542): library mode across every
 * index under SCREENCAST_HOME, a missing recording, an empty library, a
 * recording with no index, a stale index, `more`, the no-OCR note, and a
 * sessionId. Indexes are written by hand, so nothing is captured or OCR'd.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fingerprintFile, indexSidecarPath, writeIndex, INDEX_VERSION, type IndexSegment } from "../utils/recordingIndex.js";

const home = mkdtempSync(join(tmpdir(), "sc-search-"));
process.env.SCREENCAST_HOME = home;
const recordings = join(home, "recordings");
let client: Client;

/** A stand-in recording and its index, whose segments hold the given screen text. */
function indexed(name: string, ocr: string[][], opts: { ocr?: boolean; createdAt?: string } = {}): string {
  const video = join(recordings, name);
  writeFileSync(video, `fake video ${name}`);
  const segments: IndexSegment[] = ocr.map((lines, i) => ({ start: i * 10, end: (i + 1) * 10, ocr: lines }));
  writeIndex(indexSidecarPath(video), {
    version: INDEX_VERSION,
    video,
    fingerprint: fingerprintFile(video),
    durationSec: ocr.length * 10,
    createdAt: opts.createdAt ?? new Date().toISOString(),
    sceneThreshold: 0.03,
    maxFrames: 120,
    framesRead: opts.ocr === false ? 0 : ocr.length,
    ocr: opts.ocr !== false,
    segments,
  });
  return video;
}

async function call(args: Record<string, unknown>) {
  const res = await client.callTool({ name: "search_recording", arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  return {
    isError: res.isError === true,
    text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"),
    data: res.structuredContent as Record<string, unknown>,
  };
}

beforeAll(async () => {
  mkdirSync(recordings, { recursive: true });
  const { createServer } = await import("../server.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "search-test", version: "0" });
  await client.connect(b);
});
afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("search_recording handler (#542)", () => {
  it("says to index first when the library is empty", async () => {
    const r = await call({ query: "Error" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ searched: 0, total: 0 });
    expect(r.data.note).toContain("run index_recording first");
  });

  it("searches every index in the library, best first, and flags a missing recording", async () => {
    const a = indexed("a.mp4", [["Saved"], ["Error: disk full"], ["Error"]]);
    const b = indexed("b.mp4", [["Error: disk full"]]);
    const r = await call({ query: "disk full" });
    expect(r.data.searched).toBe(2);
    const hits = r.data.hits as Array<{ video: string; score: number }>;
    expect(new Set(hits.map((h) => h.video))).toEqual(new Set([a, b]));
    expect(hits.map((h) => h.score)).toEqual([...hits.map((h) => h.score)].sort((x, y) => y - x));
    rmSync(b);
    const after = await call({ query: "disk full" });
    const recs = after.data.recordings as Array<{ video: string; missing?: boolean }>;
    expect(recs.find((x) => x.video === b)?.missing).toBe(true);
    expect(recs.find((x) => x.video === a)?.missing).toBeUndefined();
  });

  it("refuses thumbnails in library mode", async () => {
    const r = await call({ query: "Error", images: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("images needs one recording");
  });

  it("refuses a recording with no index", async () => {
    const lone = join(recordings, "lone.mp4");
    writeFileSync(lone, "never indexed");
    const r = await call({ input: lone, query: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`No index for ${lone}.`);
  });

  it("counts the hits past the limit, and notes an index without screen text", async () => {
    const many = indexed("many.mp4", [["Retry"], ["Retry"], ["Retry"]]);
    const r = await call({ input: many, query: "Retry", limit: 1 });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.total).toBe(3);
    expect(r.data.more).toBe(2);
    expect(r.data.note).toBeUndefined();
    const blind = indexed("blind.mp4", [[]], { ocr: false });
    expect((await call({ input: blind, query: "x" })).data.note).toContain("no screen text");
  });

  it("warns when the recording changed after it was indexed", async () => {
    const v = indexed("changed.mp4", [["Login"]]);
    expect((await call({ input: v, query: "Login" })).data.stale).toBeUndefined();
    appendFileSync(v, " and more");
    const r = await call({ input: v, query: "Login" });
    expect(r.data.stale).toBe(true);
    expect(r.data.warning).toContain("run index_recording again");
  });

  it("finds a session's recording by sessionId", async () => {
    const v = indexed("session.mp4", [["Welcome"]]);
    const { getStore } = await import("../context.js");
    getStore().create({ id: "search-s", target: "full", outputPath: v, fps: 30, quality: "standard", pid: null, status: "stopped", startedAt: new Date().toISOString() });
    const r = await call({ sessionId: "search-s", query: "Welcome" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.total).toBe(1);
  });
});
