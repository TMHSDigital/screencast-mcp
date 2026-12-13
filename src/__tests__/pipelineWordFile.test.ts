/** #624: a pipeline word-style burn_subtitles from a file keeps whisper's
 * punctuation cues (folded into their words), as the burn_subtitles tool does. */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePending } from "../utils/pipelineRun.js";
import type { PipelineStep } from "../utils/pipelineStep.js";

const SRT = [
  "1\n00:00:01,000 --> 00:00:01,400\nThis\n",
  "2\n00:00:01,400 --> 00:00:01,900\ndemo\n",
  "3\n00:00:01,900 --> 00:00:01,900\n.\n",
  "4\n00:00:02,000 --> 00:00:02,500\nNext\n",
  "5\n00:00:02,500 --> 00:00:02,500\n,\n",
  "6\n00:00:02,600 --> 00:00:03,000\nstep!\n",
].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pipeline word captions from a subtitles file (#624)", () => {
  for (const ops of [[], [{ op: "trim", start: 0.5, end: 9 }]]) {
    it(`keeps punctuation ${ops.length ? "after a trim" : "with no earlier op"}`, async () => {
      const work = mkdtempSync(join(tmpdir(), "sc-words-"));
      dirs.push(work);
      const srt = join(work, "words.srt");
      writeFileSync(srt, SRT);
      const steps = [{ op: "burn_subtitles", subtitles: srt, style: "word" }] as unknown as PipelineStep[];
      const out: Parameters<typeof resolvePending>[4] = { audio: {}, subtitles: {} };
      let n = 0;
      const planner = (() =>
        n++ === 0 ? { pending: [{ kind: "subtitles", step: 0, ops }] } : { pending: [] }) as unknown as Parameters<typeof resolvePending>[3];
      await resolvePending("ffmpeg", steps, { warnings: [] } as unknown as Parameters<typeof resolvePending>[2], planner, out, work);
      expect(out.words?.[0]?.cues.map((c) => c.text)).toEqual(["This", "demo.", "Next,", "step!"]);
    });
  }
});
