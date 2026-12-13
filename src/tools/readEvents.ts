import { z } from "zod";
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okResponse, ScreencastError } from "../utils/errors.js";
import { READ_ONLY, looseOutput } from "../utils/toolSpec.js";
import {
  EVENT_TYPES,
  eventPaths,
  readEventLog,
  selectEvents,
  summarizeEvents,
  eventGaps,
  type InputEvent,
} from "../utils/events.js";
import { resolveSession } from "../utils/sessionSource.js";
import { getStore } from "../context.js";
import { isRunning, liveEvents } from "../utils/liveSource.js";
import { assertInputAllowed } from "../utils/paths.js";
import { lookMarkerFields, lookWindowArgs } from "../utils/lookMarker.js";

/** Events returned per call unless the caller asks for more. */
const DEFAULT_EVENT_LIMIT = 200;
const MAX_EVENT_LIMIT = 5000;

const inputSchema = {
  sessionId: z.string().min(1).optional().describe("Session id of a recording started with events: true (running ones too)."),
  input: z
    .string()
    .optional()
    .describe("Or a recording path, or its .events.jsonl."),
  from: z.number().min(0).optional().describe("Earliest video second."),
  to: z.number().min(0).optional().describe("Latest video second."),
  ...lookMarkerFields,
  types: z
    .array(z.enum(EVENT_TYPES))
    .optional()
    .describe(
      "down/up (mouse buttons; clicks are down), move (sampled cursor), wheel, key (shortcut), " +
        "typing (burst), gap (events may be missing).",
    ),
  inFrameOnly: z.boolean().optional().describe("Drop events whose cursor was outside the recorded area."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_EVENT_LIMIT)
    .optional()
    .describe(`Most events to return (default ${DEFAULT_EVENT_LIMIT}).`),
};

export function register(server: McpServer): void {
  server.registerTool(
    "read_events",
    {
      title: "Read Input Events",
      description:
        "Read the input events (clicks, scroll, cursor, shortcuts, typing bursts) of a recording made " +
        "with events: true, in video seconds and pixels; e.g. types: ['down'], then sample_frames there.",
      inputSchema,
      outputSchema: looseOutput({
        eventsPath: z.string(),
        total: z.number().int(),
        matched: z.number().int(),
        returned: z.number().int(),
        summary: z.record(z.string(), z.number()),
      }),
      annotations: READ_ONLY,
    },
    async (asked) => {
      // A marker names the window instead of seconds (#590).
      const args = await lookWindowArgs(getStore(), asked, { start: "from", end: "to" });
      let path: string;
      let all: readonly InputEvent[] | null = null;
      const running = args.sessionId ? getStore().get(args.sessionId) : undefined;
      if (running && isRunning(running)) {
        // What is logged so far, converted as stop_recording will (#527).
        if (!running.events) throw new ScreencastError(`Session "${args.sessionId}" is recording without an event log. Start the recording with events: true.`);
        path = running.events.path;
        all = liveEvents(running);
      } else if (args.sessionId) {
        // Waits for the event log to finish converting (#395).
        const record = await resolveSession(getStore(), args.sessionId);
        if (!record.events) {
          throw new ScreencastError(
            `Session "${args.sessionId}" was recorded without an event log. ` +
              "Start the recording with events: true.",
          );
        }
        path = record.events.path;
        // From the registry, not the call: checked as an input is.
        assertInputAllowed(path, "The session's event log");
      } else if (args.input) {
        if (args.input.toLowerCase().endsWith(".jsonl") && !args.input.toLowerCase().endsWith(".events.jsonl")) {
          // Only the logs start_recording writes (<video>.events.jsonl); any
          // other JSON Lines file is not an event log.
          throw new ScreencastError(`${args.input} is not an event log (<recording>.events.jsonl).`, "Pass the recording, its .events.jsonl, or sessionId.");
        }
        path = args.input.toLowerCase().endsWith(".events.jsonl") ? args.input : eventPaths(args.input).jsonl;
      } else {
        throw new ScreencastError("Pass sessionId or input.");
      }
      if (all === null) {
        if (!existsSync(path)) {
          throw new ScreencastError(`No event log at ${path}. Record with start_recording events: true.`);
        }
        all = readEventLog(path);
      }
      const matched = selectEvents(all, args);
      const limit = args.limit ?? DEFAULT_EVENT_LIMIT;
      const gaps = eventGaps(all);
      return okResponse({
        eventsPath: path,
        ...(running && isRunning(running) ? { live: true } : {}),
        total: all.length,
        matched: matched.length,
        returned: Math.min(limit, matched.length),
        summary: summarizeEvents(all),
        ...(gaps.length > 0
          ? {
              truncated: true,
              gaps,
              warning:
                "The log is missing events in the gaps listed: Windows removed the input hook, input went to an " +
                "elevated window or the lock screen, or the helper stopped. Do not read silence there as no activity.",
            }
          : {}),
        events: matched.slice(0, limit),
        ...(matched.length > limit
          ? { note: `${matched.length - limit} more matched; narrow from/to or types, or raise limit.` }
          : {}),
      });
    },
  );
}
