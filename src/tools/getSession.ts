import { z } from "zod";
import { madeFrom } from "../utils/derived.js";
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { READ_ONLY, looseOutput } from "../utils/toolSpec.js";
import { sessionAlive } from "../utils/sessions.js";
import { getArm, isArmId } from "../utils/triggers.js";
import { getStore } from "../context.js";

const inputSchema = {
  sessionId: z.string().min(1).describe("Session id returned by start_recording."),
  outputs: z.boolean().optional().describe("Also list what was made from the recording (edits, GIFs, reports), newest first."),
};

export function register(server: McpServer): void {
  server.registerTool(
    "get_session",
    {
      title: "Get Session",
      description:
        "Inspect a single recording session by id, including live status and " +
        "whether its output file exists on disk.",
      inputSchema,
      outputSchema: looseOutput({
        id: z.string(),
        status: z.string(),
        outputPath: z.string(),
        alive: z.boolean(),
        fileExists: z.boolean(),
      }),
      annotations: READ_ONLY,
    },
    async (args) => {
      if (isArmId(args.sessionId)) {
        const arm = getArm(args.sessionId);
        if (!arm) throw new ScreencastError(`No armed recording with id "${args.sessionId}".`);
        // The schema's session fields: an arm has no file of its own.
        return okResponse({ ...arm, outputPath: "", alive: false, fileExists: false, ...(arm.sessionId ? { note: `It started recording ${arm.sessionId}; get_session that id for it.` } : {}) });
      }
      const record = getStore().get(args.sessionId);
      if (!record) {
        throw new ScreencastError(`No session with id "${args.sessionId}".`);
      }
      return okResponse({
        ...record,
        alive: sessionAlive(record),
        fileExists: existsSync(record.outputPath),
        // Saved edits can be found again and re-rendered with fromEdit (#565).
        ...(args.outputs ? { outputs: madeFrom(record.outputPath) } : {}),
      });
    },
  );
}
