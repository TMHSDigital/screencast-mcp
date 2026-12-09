import { z } from "zod";
import { extname, resolve } from "node:path";
import { writeFileSync, rmSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildConcatArgs, buildConcatListContent, concatCopyBlocker } from "../utils/media.js";
import { editOutputExt } from "../utils/container.js";
import { buildAssembleArgs, clipLength, requireClipLengths } from "../utils/produce.js";
import { tempPath } from "../utils/paths.js";

const inputSchema = {
  inputs: z
    .array(z.string().min(1))
    .min(2)
    .describe("Video paths to join, in order."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "concat",
    {
      title: "Concatenate Videos",
      description:
        "Join videos end to end with hard cuts: stream copy when they match, else a re-encode (`mode` " +
        "says which). For transitions use xfade_transition or assemble_highlights.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        // The concat demuxer resolves relative list entries against the list
        // file's directory (the OS temp dir), not our cwd, so inputs must be
        // absolute by the time they are written to the list.
        const inputs = args.inputs.map((f) => resolve(f));
        for (const f of inputs) {
          requireInput(f);
        }
        const infos = await Promise.all(inputs.map((f) => probeMedia(f)));
        // The schema requires two or more inputs; this guard just narrows.
        const [firstInput] = inputs;
        const [first] = infos;
        if (firstInput === undefined || first === undefined) throw new ScreencastError("concat needs at least two inputs.");
        const durations = infos.map((i) => clipLength(i));
        const durationSec = durations.every((d) => d !== null) ? durations.reduce((a, d) => a + d!, 0) : null;
        // Mismatched inputs make the concat demuxer write a broken file (#206),
        // and a copy carries any hidden frames along (#203): re-encode then.
        const reason = concatCopyBlocker(inputs, infos);
        if (reason !== null) {
          const output = editOutput(args.output, "concat", editOutputExt(firstInput), { overwrite: args.overwrite });
          const even = (n: number | null) => (n !== null && n >= 2 ? n - (n % 2) : undefined);
          // Re-encoding cuts on each clip's length, so it must be known (#489).
          const ffArgs = buildAssembleArgs(
            inputs,
            requireClipLengths(infos, inputs),
            output,
            { transition: "cut", width: even(first.width), height: even(first.height), fps: first.fps ?? undefined },
            infos.map((i) => i.audioCodec !== null),
          );
          await runEditJob(ffArgs, { output, durationSec, extra });
          return okResponse({ outputPath: output, inputCount: inputs.length, mode: "reencode", reason });
        }
        const ext = extname(firstInput) || ".mp4";
        const output = editOutput(args.output, "concat", ext, { overwrite: args.overwrite, anyContainer: true });
        const listFile = tempPath(".txt");
        writeFileSync(listFile, buildConcatListContent(inputs));
        try {
          await runEditJob(buildConcatArgs(listFile, output), { output, durationSec, extra });
        } finally {
          rmSync(listFile, { force: true });
        }
        return okResponse({ outputPath: output, inputCount: inputs.length, mode: "copy" });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
