import { z } from "zod";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, requireInput, overwriteField, editOutputField, requireSize, withWorkDir } from "../utils/editTool.js";
import { okResponse } from "../utils/errors.js";
import { WRITES_FILE, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg, probeMedia } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import {
  buildCursorArgs,
  cursorSpritePath,
  transformCursor,
  DEFAULT_CURSOR_SIZE,
  DEFAULT_HIDE_AFTER_SEC,
  cursorOptionsSchema,
  loadCursor,
} from "../utils/cursor.js";
import { editOutputExt } from "../utils/container.js";

const o = cursorOptionsSchema;

const inputSchema = {
  input: z.string().min(1).describe("Path to the recording."),
  events: o.events.describe("Event log (default: the input's .events.jsonl)."),
  size: o.size.describe(`Times a typical cursor's size (default ${DEFAULT_CURSOR_SIZE}).`),
  smoothing: o.smoothing.describe("0 = as logged, 1 = floaty (default 0.5)."),
  hideAfterSec: o.hideAfterSec.describe(`Hide when the mouse rests this long; 0 = never (default ${DEFAULT_HIDE_AFTER_SEC}).`),
  clicks: o.clicks.describe("Ripple on clicks (default true)."),
  spotlight: o.spotlight.describe("Dim all but the area around the cursor."),
  dryRun: z.boolean().optional().describe("Return the plan; write nothing."),
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "cursor",
    {
      title: "Re-rendered Cursor",
      description:
        'Draw a smoothed, scaled cursor that hides when idle from the event log of a start_recording cursor: "events" ' +
        "recording (no OS cursor in the video), with click ripples and an optional spotlight.",
      inputSchema,
      outputSchema: looseOutput({ segments: z.number().int() }),
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      requireFfmpeg();
      requireInput(args.input);
      const info = await probeMedia(args.input);
      const { width, height } = requireSize(info, args.input);
      const plan = transformCursor(loadCursor(args.input, args.events, args, info.durationSec));
      const summary = {
        segments: plan.path.length,
        clicks: plan.clicks.length,
        shownSec: Math.round(plan.visible.reduce((s, [a, b]) => s + (Math.min(b, info.durationSec ?? b) - a), 0) * 10) / 10,
      };
      if (args.dryRun) return okResponse({ dryRun: true, ...summary, visible: plan.visible });
      const output = editOutput(args.output, "cursor", editOutputExt(args.input), { overwrite: args.overwrite });
      return await withWorkDir("cursor", async (work) => {
        const cmdFile = join(work, "cursor.cmd");
        const { args: ffArgs, commands } = buildCursorArgs(
          args.input, output, plan, { size: args.size, clicks: args.clicks, spotlight: args.spotlight },
          { width, height }, cursorSpritePath(), cmdFile,
        );
        writeFileSync(cmdFile, commands);
        await runEditJob(ffArgs, { output, durationSec: info.durationSec, extra });
        return okResponse({ outputPath: output, ...summary });
      });
    },
  );
}
