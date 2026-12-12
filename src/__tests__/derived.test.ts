/** delete_recording removes what was made from a recording (#574). */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { derivedFrom, derivedLogPath, derivedOf, forgetDerived, noteDerived, readDerived } from "../utils/derived.js";

const home = mkdtempSync(join(tmpdir(), "sc-derived-"));
process.env.SCREENCAST_HOME = home;
const outside = mkdtempSync(join(tmpdir(), "sc-derived-out-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});
const at = (...p: string[]) => {
  const f = join(home, ...p);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, "x");
  return f;
};

describe("the derived log", () => {
  it("takes only a report tool's own files from a folder it shares", () => {
    const root = mkdtempSync(join(home, "shared-"));
    const rec = join(root, "rec.mp4");
    writeFileSync(rec, "x");
    const folder = join(root, "edits", "report-1");
    mkdirSync(folder, { recursive: true });
    for (const f of ["report.md", "report.json", "clip.mp4", "contact-sheet.png", "keep-me.mp4"]) writeFileSync(join(folder, f), "x");
    noteDerived("bug_report", rec, [folder], root);
    const made = derivedFrom(rec, root);
    expect(made.files.map((f) => f.slice(folder.length + 1)).sort()).toEqual(["clip.mp4", "contact-sheet.png", "report.json", "report.md"]);
    expect(made.dirs).toEqual([folder]);
    // SCREENCAST_HOME itself or one of its own folders is never a report folder.
    noteDerived("step_guide", rec, [root], root);
    expect(derivedFrom(rec, root).dirs).toEqual([folder]);
  });

  it("gives a reused output name to the newest call that wrote it", () => {
    const root = mkdtempSync(join(home, "reuse-"));
    const [a, b, out] = [join(root, "a.mp4"), join(root, "b.mp4"), join(root, "demo.mp4")];
    for (const f of [a, b, out]) writeFileSync(f, "x");
    noteDerived("trim", a, [out], root);
    noteDerived("trim", b, [out], root);
    expect(derivedFrom(a, root).files).toEqual([]);
    expect(derivedFrom(b, root).files).toEqual([out]);
  });

  it("leaves a file that changed after the call that made it", () => {
    const root = mkdtempSync(join(home, "later-"));
    const [a, out] = [join(root, "a.mp4"), join(root, "a-trim.mp4")];
    for (const f of [a, out]) writeFileSync(f, "x");
    noteDerived("trim", a, [out], root);
    const later = Date.now() / 1000 + 60;
    utimesSync(out, later, later);
    expect(derivedFrom(a, root).files).toEqual([]);
  });

  it("rewrites the log only under the lock appends take (#627)", () => {
    const root = mkdtempSync(join(home, "lock-"));
    const log = derivedLogPath(root);
    noteDerived("trim", join(root, "a.mp4"), [join(root, "a-trim.mp4")], root);
    // Another server instance holds the log's lock (mid-append).
    writeFileSync(`${log}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), nonce: "x" }));
    forgetDerived([join(root, "a.mp4")], root);
    expect(readDerived(root)).toHaveLength(1); // not rewritten behind the holder's back
    rmSync(`${log}.lock`);
    forgetDerived([join(root, "a.mp4")], root);
    expect(readDerived(root)).toHaveLength(0);
  });

  it("follows what was made from a recording, and from that, under SCREENCAST_HOME only", () => {
    const root = mkdtempSync(join(home, "log-"));
    const rec = join(root, "rec.mp4");
    const srt = join(root, "edits", "captions.srt");
    const spa = join(root, "edits", "captions.srt.spa.srt");
    const clip = join(root, "edits", "clip.mp4");
    const report = join(root, "edits", "bug-report-1");
    for (const f of [rec, srt, spa, clip]) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "x");
    }
    mkdirSync(report);
    const away = join(outside, "mine.mp4");
    writeFileSync(away, "x");
    noteDerived("transcribe", rec, [srt], root);
    noteDerived("translate_subtitles", srt, [spa], root);
    noteDerived("trim", rec, [clip, away], root);
    noteDerived("bug_report", rec, [report], root);
    noteDerived("trim", join(root, "other.mp4"), [join(root, "edits", "unrelated.mp4")], root);
    const made = derivedFrom(rec, root);
    expect(made.files.sort()).toEqual([clip, spa, srt].sort());
    expect(made.dirs).toEqual([report]);
    forgetDerived([srt, spa], root);
    expect(readDerived(root).some((e) => e.output === spa)).toBe(false);
    expect(derivedFrom(rec, root).files).toEqual([clip]);
  });

  it("reads a call's source and outputs from its arguments and result", () => {
    const sess = (id: string) => (id === "s1" ? "C:\\r\\rec.mp4" : undefined);
    expect(derivedOf("trim", { input: "a.mp4" }, { outputPath: "b.mp4" }, sess)).toEqual({ source: "a.mp4", outputs: ["b.mp4"] });
    expect(derivedOf("bug_report", { sessionId: "s1" }, { outputDir: "d" }, sess)).toEqual({ source: "C:\\r\\rec.mp4", outputs: ["d"] });
    expect(derivedOf("sample_frames", { input: "a.mp4" }, { frameDir: "f" }, sess)).toBeNull();
    expect(derivedOf("stop_recording", { sessionId: "s1" }, { outputPath: "C:\\r\\rec.mp4" }, sess)).toBeNull();
  });
});

describe("delete_recording and what was made from it", () => {
  let client: Client;
  beforeAll(async () => {
    const { createServer } = await import("../server.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "derived-test", version: "0" });
    await client.connect(b);
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: res.isError === true, data: res.structuredContent as Record<string, unknown>, text: JSON.stringify(res.content) };
  };

  it("deletes the transcript and its translation made through tools, and can keep them", async () => {
    const rec = at("recordings", "talk.mp4");
    const srt = at("edits", "captions-1.srt");
    writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\nHello\n\n");
    // A transcript made from the recording (transcribe needs whisper here, so note it directly).
    noteDerived("transcribe", rec, [srt]);
    const tr = await call("translate_subtitles", { input: srt, language: "spa", translations: ["Hola"] });
    expect(tr.isError, tr.text).toBe(false);
    const spa = String(tr.data.outputPath);
    expect(readFileSync(derivedLogPath(), "utf8")).toContain("translate_subtitles");

    const kept = at("recordings", "keep.mp4");
    const keptSrt = at("edits", "keep.srt");
    noteDerived("transcribe", kept, [keptSrt]);
    const k = await call("delete_recording", { input: kept, includeDerived: false });
    expect(k.isError, k.text).toBe(false);
    expect(existsSync(keptSrt)).toBe(true);

    const d = await call("delete_recording", { input: rec });
    expect(d.isError, d.text).toBe(false);
    for (const gone of [rec, srt, spa]) expect(existsSync(gone), gone).toBe(false);
    expect((d.data.derived as string[]).length).toBe(2);
    expect(readDerived().some((e) => e.source === rec)).toBe(false);
  });
});
