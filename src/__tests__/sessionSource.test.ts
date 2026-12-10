/**
 * The shared { input?, sessionId? } resolver (#395): every tool that takes a
 * sessionId waits for the session's finalizers, checks the file exists, and
 * fails with the same wording. The session store is a fake.
 */
import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SessionStore, type SessionRecord } from "../utils/sessions.js";

const sessions = new Map<string, Partial<SessionRecord>>();
// Finalizers come from a real store (#483); records from the map. The store
// is passed in, as the tools pass theirs (#501).
const finalizers = new SessionStore(join(tmpdir(), "sc-sessionsource-unused.json"));
const store = { get: (id: string) => sessions.get(id), whenFinalized: (id: string) => finalizers.whenFinalized(id) } as unknown as SessionStore;

const { resolveSession, resolveSessionMedia } = await import("../utils/sessionSource.js");

const dir = mkdtempSync(join(tmpdir(), "sessionsource-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const video = join(dir, "take.mp4");
const events = join(dir, "take.events.jsonl");
writeFileSync(video, "");

function add(id: string, rec: Partial<SessionRecord>): void {
  sessions.set(id, { id, status: "stopped", outputPath: video, ...rec });
}

beforeEach(() => sessions.clear());

describe("resolveSessionMedia (#395)", () => {
  it("needs input or sessionId, and only one unless allowBoth", async () => {
    await expect(resolveSessionMedia(store, {})).rejects.toThrow("Provide input (a recording path) or sessionId.");
    add("s", {});
    await expect(resolveSessionMedia(store, { input: video, sessionId: "s" })).rejects.toThrow(
      "Provide exactly one of: input (a recording path) or sessionId.",
    );
    const both = await resolveSessionMedia(store, { input: video, sessionId: "s" }, { allowBoth: true });
    expect(both.path).toBe(video);
    expect(both.record?.id).toBe("s");
  });

  it("refuses an unknown, live, or paused session, and one whose file is gone", async () => {
    await expect(resolveSessionMedia(store, { sessionId: "nope" })).rejects.toThrow('No session with id "nope".');
    add("live", { status: "recording" });
    await expect(resolveSessionMedia(store, { sessionId: "live" })).rejects.toThrow("The recording is still running; stop_recording it first.");
    add("paused", { status: "paused" });
    await expect(resolveSession(store, "paused")).rejects.toThrow("stop_recording it first");
    const gone = join(dir, "gone.mp4");
    add("gone", { outputPath: gone });
    await expect(resolveSessionMedia(store, { sessionId: "gone" })).rejects.toThrow(`The session's recording is missing: ${gone}`);
    await expect(resolveSessionMedia(store, { input: gone })).rejects.toThrow(`Input file not found: ${gone}`);
  });

  it("waits for the session's finalizers before returning", async () => {
    add("fin", { events: { path: events } as SessionRecord["events"] });
    let finish!: () => void;
    // The event log only appears once the finalizer runs, as after ffmpeg exits.
    finalizers.trackFinalizer("fin", new Promise<void>((r) => (finish = r)).then(() => writeFileSync(events, "")));
    let settled = false;
    const pending = resolveSessionMedia(store, { sessionId: "fin" }).then((m) => {
      settled = true;
      return m;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    finish();
    const media = await pending;
    expect(media.eventsPath).toBe(events);
    rmSync(events);
  });

  it("prefers the session's markers, else the sidecar's", async () => {
    add("m", { markers: [{ t: 1, label: "a" }] as SessionRecord["markers"] });
    expect((await resolveSessionMedia(store, { sessionId: "m" })).markers).toEqual([{ t: 1, label: "a" }]);
    add("none", {});
    expect((await resolveSessionMedia(store, { sessionId: "none" })).markers).toEqual([]);
  });
});
