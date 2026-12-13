/** #594: a finished event log is parsed once while it is unchanged. */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEventLog } from "../utils/events.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readEventLog (#594)", () => {
  it("returns the same parse until the file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-evcache-"));
    dirs.push(dir);
    const log = join(dir, "rec.mp4.events.jsonl");
    writeFileSync(log, '{"t":1,"type":"down","x":5,"y":6}\n');
    const first = readEventLog(log);
    expect(first).toHaveLength(1);
    expect(readEventLog(log)).toBe(first);
    writeFileSync(log, '{"t":1,"type":"down","x":5,"y":6}\n{"t":2,"type":"down","x":7,"y":8}\n');
    utimesSync(log, new Date(), new Date(Date.now() + 5000));
    const second = readEventLog(log);
    expect(second).not.toBe(first);
    expect(second).toHaveLength(2);
  });
});
