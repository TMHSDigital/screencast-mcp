// Golden test for planPipeline (#478). The fixture holds every distinct call
// the unit tests made to planPipeline when it was recorded (301 cases, every
// op, 31 of them errors), with its result or error message. Refactoring the
// planner must leave each one byte-identical. The inputs carry Windows paths,
// which the filtergraph escaping treats per platform, so this runs on Windows
// (CI's Windows leg).
//
// To refresh it after a deliberate change in planner output, re-record: wrap
// planPipeline to append JSON.stringify({ a: args, result, error }) per call,
// run the unit tests, then dedupe by args and gzip the list into the fixture.
// Snapshot the args before the call (the planner reads them as given) and
// write Infinity as "__Infinity__".
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { planPipeline } from "../utils/pipeline.js";

interface GoldenCase {
  a: Parameters<typeof planPipeline>;
  result?: unknown;
  error?: string;
}

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "planPipeline.golden.json.gz");
// JSON has no Infinity (a cursor's open-ended visible span uses it), so the
// fixture spells it as a string; plans are compared in that same form.
const INF: Record<string, number> = { __Infinity__: Infinity, "__-Infinity__": -Infinity };
const revive = (_k: string, v: unknown) => (typeof v === "string" && v in INF ? INF[v] : v);
const encode = (_k: string, v: unknown) => (v === Infinity ? "__Infinity__" : v === -Infinity ? "__-Infinity__" : v);
const cases = JSON.parse(gunzipSync(readFileSync(fixture)).toString("utf8"), revive) as GoldenCase[];

describe.runIf(process.platform === "win32")("planPipeline golden output (#478)", () => {
  it("has a case for every op", () => {
    const ops = new Set(cases.flatMap((c) => (c.a[2] ?? []).map((s) => s.op)));
    expect(ops.size).toBeGreaterThanOrEqual(28);
  });

  it.each(cases.map((c, i) => [i, c] as const))("case %i plans as recorded", (_i, c) => {
    let result: unknown;
    let error: string | undefined;
    try {
      result = planPipeline(...c.a);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (c.error !== undefined) {
      expect(error).toBe(c.error);
    } else {
      expect(error).toBeUndefined();
      // Compared as JSON, the form the fixture was recorded in.
      expect(JSON.parse(JSON.stringify(result, encode), revive)).toEqual(c.result);
    }
  });
});
