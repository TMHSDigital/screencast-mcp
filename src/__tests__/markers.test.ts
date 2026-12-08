/**
 * add_marker through the MCP tool layer (#174): live markers on the video
 * clock, kept in the session record (and so in get_session) and in the
 * sidecar, plus marking a stopped recording or a plain file with `at`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const home = mkdtempSync(join(tmpdir(), "sc-markers-tool-"));
process.env.SCREENCAST_HOME = home;
let client: Client;

beforeAll(async () => {
  const { createServer } = await import("../server.js");
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  client = new Client({ name: "markers-test", version: "0.0.0" });
  await client.connect(clientSide);
});
afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { isError: res.isError === true, text, json: res.isError ? null : (JSON.parse(text) as Record<string, unknown>) };
}

describe("add_marker (#174)", () => {
  it("stamps a running recording on its video clock and keeps the markers through a stop", async () => {
    const { getStore } = await import("../context.js");
    const output = join(home, "rec.mp4");
    const store = getStore();
    store.create({
      id: "rec-live",
      target: "full",
      outputPath: output,
      fps: 30,
      quality: "standard",
      pid: null,
      status: "recording",
      startedAt: new Date().toISOString(),
      videoStartMs: Date.now() - 5_000,
    });

    const live = await call("add_marker", { sessionId: "rec-live", label: "bug appears" });
    expect(live.isError, live.text).toBe(false);
    const t = (live.json!.marker as { t: number }).t;
    expect(t).toBeGreaterThanOrEqual(5);
    expect(t).toBeLessThan(10);
    await call("add_marker", { sessionId: "rec-live", label: "earlier", at: 1 });

    // A stop patches other fields only; the markers stay (#235 merge).
    store.update("rec-live", { status: "stopped", stoppedAt: new Date().toISOString(), durationSec: 20 });
    const got = await call("get_session", { sessionId: "rec-live" });
    expect((got.json!.markers as Array<{ label: string }>).map((m) => m.label)).toEqual(["earlier", "bug appears"]);
    const sidecar = JSON.parse(readFileSync(join(home, "rec.mp4.markers.json"), "utf8"));
    expect(sidecar.sessionId).toBe("rec-live");
    expect(sidecar.markers).toHaveLength(2);

    // Stopped: "now" means nothing, a time inside the video is fine, past the end is not.
    const now = await call("add_marker", { sessionId: "rec-live", label: "late" });
    expect(now.isError).toBe(true);
    expect(now.text).toMatch(/Pass at/);
    expect((await call("add_marker", { sessionId: "rec-live", label: "x", at: 25 })).text).toMatch(/past the end/);
    const later = await call("add_marker", { sessionId: "rec-live", label: "fixed", at: 15 });
    expect(later.json!.count).toBe(3);
  });

  it("marks a plain file in its sidecar, with at", async () => {
    const video = join(home, "plain.mp4");
    writeFileSync(video, "not really a video");
    expect((await call("add_marker", { input: video, label: "x" })).text).toMatch(/Pass at/);
    const res = await call("add_marker", { input: video, label: "step 2", at: 3.5 });
    expect(res.isError, res.text).toBe(false);
    expect(existsSync(join(home, "plain.mp4.markers.json"))).toBe(true);
    expect((await call("add_marker", { label: "x" })).text).toMatch(/sessionId or input/);
    expect((await call("add_marker", { sessionId: "nope", label: "x" })).text).toMatch(/No session/);
  });
});

describe("add_marker list, rename, move, remove (#466)", () => {
  type Listed = { index: number; t: number; label: string };
  const listed = (r: { json: Record<string, unknown> | null }) => r.json!.markers as Listed[];

  it("edits a session's markers in the record and the sidecar together", async () => {
    const { getStore } = await import("../context.js");
    const output = join(home, "edit.mp4");
    getStore().create({
      id: "rec-edit",
      target: "full",
      outputPath: output,
      fps: 30,
      quality: "standard",
      pid: null,
      status: "stopped",
      startedAt: new Date().toISOString(),
      durationSec: 30,
    });
    for (const [label, at] of [["intro", 1], ["dup", 5], ["dup", 9]] as const) {
      await call("add_marker", { sessionId: "rec-edit", label, at });
    }
    expect(listed(await call("add_marker", { sessionId: "rec-edit", action: "list" }))).toEqual([
      { index: 1, t: 1, label: "intro" },
      { index: 2, t: 5, label: "dup" },
      { index: 3, t: 9, label: "dup" },
    ]);

    // Duplicate labels: the index picks the one meant.
    await call("add_marker", { sessionId: "rec-edit", action: "rename", index: 3, label: "fixed" });
    // Moving re-sorts: "dup" at 5 goes after "fixed" at 9.
    const moved = await call("add_marker", { sessionId: "rec-edit", action: "move", index: 2, at: 12 });
    expect(listed(moved).map((m) => m.label)).toEqual(["intro", "fixed", "dup"]);
    expect((await call("add_marker", { sessionId: "rec-edit", action: "move", index: 1, at: 99 })).text).toMatch(/past the end/);
    const removed = await call("add_marker", { sessionId: "rec-edit", action: "remove", index: 1 });
    expect(removed.json!.count).toBe(2);

    const session = await call("get_session", { sessionId: "rec-edit" });
    const sidecar = JSON.parse(readFileSync(join(home, "edit.mp4.markers.json"), "utf8"));
    const want = [{ t: 9, label: "fixed" }, { t: 12, label: "dup" }];
    expect((session.json!.markers as Listed[]).map(({ t, label }) => ({ t, label }))).toEqual(want);
    expect(sidecar.markers.map(({ t, label }: Listed) => ({ t, label }))).toEqual(want);
    expect(sidecar.sessionId).toBe("rec-edit");
  });

  it("edits a plain file's sidecar and names what is missing", async () => {
    const video = join(home, "plain2.mp4");
    writeFileSync(video, "x");
    expect((await call("add_marker", { input: video, action: "remove", index: 1 })).text).toMatch(/no markers/);
    await call("add_marker", { input: video, label: "a", at: 2 });
    await call("add_marker", { input: video, label: "b", at: 4 });
    expect((await call("add_marker", { input: video, action: "remove" })).text).toMatch(/Pass index/);
    expect((await call("add_marker", { input: video, action: "rename", index: 1 })).text).toMatch(/Pass label/);
    expect((await call("add_marker", { input: video, action: "move", index: 1 })).text).toMatch(/Pass at/);
    expect((await call("add_marker", { input: video, action: "remove", index: 3 })).text).toMatch(/pick 1 to 2/);
    const res = await call("add_marker", { input: video, action: "remove", index: 1 });
    expect(listed(res)).toEqual([{ index: 1, t: 4, label: "b" }]);
    expect(listed(await call("add_marker", { input: video, action: "list" }))).toEqual([{ index: 1, t: 4, label: "b" }]);
    expect((await call("add_marker", { input: video })).text).toMatch(/Pass label/);
  });
});
