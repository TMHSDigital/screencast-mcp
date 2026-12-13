/** #563: a replay clip carries the app logs and perf samples of its window. */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetReplayExtras, registerReplayExtras, saveReplayExtras } from "../utils/replayExtras.js";
import { checkStartChoices } from "../utils/startPlan.js";

const dir = mkdtempSync(join(tmpdir(), "sc-replay-extras-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("replay logs and perf (#563)", () => {
  it("writes only the clip's window, timed from the clip's start", () => {
    const start = 1_000_000;
    registerReplayExtras("r1", {
      startMs: start,
      logs: () => [
        { epochMs: start + 5_000, source: "app", line: "early" },
        { epochMs: start + 42_000, source: "app", line: "ERROR checkout failed" },
      ],
      perf: () => [
        { epochMs: start + 10_000, sysCpu: 5, sysMem: 40 },
        { epochMs: start + 41_000, sysCpu: 90, sysMem: 41 },
      ],
    });
    const out = join(dir, "clip.mp4");
    const got = saveReplayExtras("r1", out, 30, 60, start + 70_000);
    const logs = readFileSync(got.logsPath!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const perf = readFileSync(got.perfPath!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(logs.map((l) => [l.t, l.text ?? l.line])).toEqual([[12, "ERROR checkout failed"]]);
    expect(perf.map((p) => [p.t, p.sysCpu])).toEqual([[11, 90]]);
    forgetReplayExtras("r1");
    expect(saveReplayExtras("r1", out, 30, 60)).toEqual({});
  });

  it("start_recording no longer refuses logs or perf with a replay buffer", () => {
    expect(() => checkStartChoices({ replay: true, perf: true, logs: true } as never, { windowHwnd: false, wgcAvailable: false })).not.toThrow();
  });
});
