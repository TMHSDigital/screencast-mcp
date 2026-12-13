import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildSpeedArgs } from "../utils/media.js";
import { editOutputExt } from "../utils/container.js";
import { buildSpeedRangesArgs, checkSpeedRanges, rangesSavedSec } from "../utils/idle.js";
import { speedFields } from "../utils/stepFields.js";
import { fpsFilter } from "../utils/effects.js";
import { carrySidecars } from "../utils/sidecarRetime.js";

const inputSchema = {
  input: z.string().min(1).describe("Source video path."),
  factor: speedFields.factor.describe("Whole clip: >1 faster, <1 slower."),
  segments: speedFields.segments.describe("Or fast-forward just these ranges (audio shortened, not pitched); ease ramps in/out over that many seconds."),
  interpolate: speedFields.interpolate.describe("Slow motion (factor < 1): blend or motion-synthesize frames."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "speed",
    {
      title: "Change Speed",
      description:
        "Change playback speed, or fast-forward ranges, and re-encode. Audio is retempo'd to match.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      requireFfmpeg();
      requireInput(args.input);
      if ((args.factor === undefined) === (args.segments === undefined)) {
        // Say which mistake it is: both given, or neither (#489).
        throw new ScreencastError(
          args.factor === undefined
            ? "Pass factor (the whole clip) or segments (ranges)."
            : "Pass factor (the whole clip) or segments (ranges), not both.",
        );
      }
      const { audioCodec, durationSec, fps } = await probeMedia(args.input);
      const ext = editOutputExt(args.input);
      const output = editOutput(args.output, "speed", ext, { overwrite: args.overwrite });
      const hasAudio = audioCodec !== null;
      if (args.segments) {
        const ranges = checkSpeedRanges(args.segments, durationSec);
        const saved = rangesSavedSec(ranges);
        await runEditJob(buildSpeedRangesArgs(args.input, output, ranges, { withAudio: hasAudio, fps }), {
          output,
          durationSec: durationSec !== null ? durationSec - saved : null,
          inputDurationSec: durationSec,
          extra,
        });
        // The recording's events, logs, perf and markers, on the output's clock (#577).
        const carried = carrySidecars(args.input, output, [{ op: "cut", spans: ranges }], { width: null, height: null, durationSec: durationSec !== null ? durationSec - saved : null });
        return okResponse({ outputPath: output, segments: ranges, savedSec: Number(saved.toFixed(2)), audio: hasAudio, ...carried });
      }
      const factor = args.factor!;
      if (args.interpolate && factor >= 1) throw new ScreencastError("interpolate is for slow motion (factor below 1).");
      const ffArgs = buildSpeedArgs(
        args.input,
        output,
        factor,
        hasAudio,
        undefined,
        args.interpolate && { filter: fpsFilter(fps ?? 30, args.interpolate, durationSec !== null ? durationSec / factor : null) },
        fps,
      );
      // Progress follows the output; the timeout follows the input ffmpeg decodes (#237).
      await runEditJob(ffArgs, {
        output,
        durationSec: durationSec !== null ? durationSec / factor : null,
        inputDurationSec: durationSec,
        extra,
      });
      const carried = carrySidecars(args.input, output, [{ op: "speed", factor }], { width: null, height: null, durationSec: durationSec !== null ? durationSec / factor : null });
      return okResponse({ outputPath: output, factor, audio: hasAudio, ...carried });
    },
  );
}
