import { z } from "zod";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { editOutput, overwriteField, editOutputField } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { OUTPUT_PATH, WRITES_FILE } from "../utils/toolSpec.js";
import { requireFfmpeg } from "../utils/ffmpeg.js";
import { runEditJob } from "../utils/jobs.js";
import { buildTitleCard, DEFAULT_TITLE_DURATION } from "../utils/produce.js";
import { titleCardExtras } from "../utils/textScene.js";
import { bundledFontPath, resolveTextFont } from "../utils/fonts.js";
import { tempPath } from "../utils/paths.js";
import { fontFileSchema } from "../utils/callout.js";

const inputSchema = {
  text: z.string().min(1).describe("Title text. Multiple lines are allowed (use \\n)."),
  duration: z.number().positive().optional().describe("Card length in seconds (default 3)."),
  width: z.number().int().positive().optional().describe("Card width (default 1920)."),
  height: z.number().int().positive().optional().describe("Card height (default 1080)."),
  fps: z.number().int().positive().optional().describe("Card fps (default 30)."),
  bg: z.string().optional().describe("Background color (default black)."),
  fontColor: z.string().optional().describe("Text color (default white)."),
  fontSize: z.number().int().positive().optional().describe("Text size in px (default 96)."),
  bold: z.boolean().optional().describe("Use the bold weight (default true)."),
  ...titleCardExtras,
  fontFile: fontFileSchema,
  output: editOutputField,
  overwrite: overwriteField,
};

export function register(server: McpServer): void {
  server.registerTool(
    "title_card",
    {
      title: "Title Card",
      description:
        "Generate a title card clip (centered text, optional subtitle, animation and QR code, on a color, gradient or image; " +
        "silent audio track) to stitch in with assemble_highlights. Uncoverable characters are reported in warnings.",
      inputSchema,
      outputSchema: OUTPUT_PATH,
      annotations: WRITES_FILE,
    },
    async (args, extra) => {
      try {
        requireFfmpeg();
        const output = editOutput(args.output, "title", ".mp4", { overwrite: args.overwrite });
        const font = resolveTextFont(args.text, { weight: args.bold === false ? "regular" : "bold", fontFile: args.fontFile });
        // Write the text to a temp file so arbitrary content (quotes, colons,
        // percent signs) needs no inline filtergraph escaping.
        const textFile = tempPath(".txt");
        const assFile = tempPath(".ass");
        const qrFile = tempPath(".png");
        let qr: Record<string, unknown> | undefined;
        writeFileSync(textFile, args.text);
        try {
          if (args.bgImage && !existsSync(args.bgImage)) throw new ScreencastError(`Background image not found: ${args.bgImage}`);
          const card = buildTitleCard(textFile, font.fontFile, output, {
            duration: args.duration,
            width: args.width,
            height: args.height,
            fps: args.fps,
            bg: args.bg,
            fontColor: args.fontColor,
            fontSize: args.fontSize,
            text: args.text,
            subtitle: args.subtitle,
            animation: args.animation,
            bgTo: args.bgTo,
            bgImage: args.bgImage,
            assFile,
            fontsDir: dirname(bundledFontPath("regular")),
            qr: args.qr,
            qrFile,
          });
          if (card.ass) writeFileSync(assFile, card.ass);
          if (card.qr) {
            // Made here, in memory (#434): nothing is fetched.
            writeFileSync(qrFile, card.qr.png);
            const { png: _png, file: _file, ...drawn } = card.qr;
            qr = drawn;
          }
          await runEditJob(card.args, { output, durationSec: args.duration ?? DEFAULT_TITLE_DURATION, extra });
        } finally {
          rmSync(textFile, { force: true });
          rmSync(assFile, { force: true });
          rmSync(qrFile, { force: true });
        }
        return okResponse({
          outputPath: output,
          ...(qr && { qr }),
          ...((font.fallback || args.fontFile) && { fontFile: font.fontFile }),
          ...(font.warning && { warnings: [font.warning] }),
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
