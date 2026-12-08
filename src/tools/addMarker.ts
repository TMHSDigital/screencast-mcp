import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { requireInput } from "../utils/editTool.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { looseOutput } from "../utils/toolSpec.js";
import { assertOutputAllowed } from "../utils/paths.js";
import {
  cleanLabel,
  editMarker,
  insertMarker,
  markersPath,
  readMarkers,
  writeMarkers,
  MAX_LABEL,
  type Marker,
  type MarkerEdit,
} from "../utils/chapters.js";
import { getStore } from "../context.js";
import { addSessionMarker, editSessionMarker } from "../utils/sessionMarker.js";

/** Adds, lists, renames, moves or removes markers (#466) in the session
 * record and its sidecar. remove deletes one, so it is not read-only or
 * idempotent; it touches only the marker it names. */
const EDITS_MARKERS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const inputSchema = {
  action: z.enum(["add", "list", "rename", "move", "remove"]).optional().describe("Default add."),
  label: z.string().min(1).max(MAX_LABEL).optional().describe('e.g. "bug appears"; the new label for rename.'),
  sessionId: z.string().min(1).optional().describe("Recording to mark (a stopped one needs at)."),
  input: z.string().min(1).optional().describe("Or a video path (needs at)."),
  at: z.number().min(0).optional().describe("Video second (default: now, while recording); the new time for move."),
  index: z.number().int().min(1).optional().describe("Marker to change, as list numbers them."),
};

const r3 = (t: number) => Math.round(t * 1000) / 1000;
const numbered = (markers: readonly Marker[]) => markers.map((m, i) => ({ index: i + 1, t: r3(m.t), label: m.label }));

type Args = { action?: string; label?: string; at?: number; index?: number };

/** The MarkerEdit an action asks for, with the field it needs checked. */
function markerEdit(args: Args): MarkerEdit {
  const action = args.action as MarkerEdit["action"];
  if (args.index === undefined) throw new ScreencastError(`Pass index to ${action} a marker (action list numbers them).`);
  if (action === "rename") {
    if (!args.label) throw new ScreencastError("Pass label: the new name.");
    return { action, index: args.index, label: args.label };
  }
  if (action === "move") {
    if (args.at === undefined) throw new ScreencastError("Pass at: the new video second.");
    return { action, index: args.index, t: args.at };
  }
  return { action: "remove", index: args.index };
}

export function register(server: McpServer): void {
  server.registerTool(
    "add_marker",
    {
      title: "Add Marker",
      description:
        "Mark a labelled moment on a recording, live or at a second; or list, rename, move or remove " +
        "markers. Kept in the session and a sidecar; chapters and pipeline turn markers into chapters.",
      inputSchema,
      outputSchema: looseOutput({ count: z.number().int(), markersPath: z.string() }),
      annotations: EDITS_MARKERS,
    },
    async (args) => {
      try {
        if (!args.sessionId && !args.input) throw new ScreencastError("Pass sessionId or input.");
        const action = args.action ?? "add";
        const store = getStore();

        if (action === "list") {
          let markers: Marker[];
          let path: string;
          if (args.sessionId) {
            const record = store.get(args.sessionId);
            if (!record) throw new ScreencastError(`No session with id "${args.sessionId}".`);
            markers = [...(record.markers ?? [])].sort((a, b) => a.t - b.t);
            path = markersPath(record.outputPath);
          } else {
            requireInput(args.input!);
            markers = readMarkers(args.input!);
            path = markersPath(args.input!);
          }
          return okResponse({ markers: numbered(markers), count: markers.length, markersPath: path });
        }

        if (action !== "add") {
          const edit = markerEdit(args);
          if (args.sessionId) {
            const res = editSessionMarker(store, args.sessionId, edit);
            return okResponse({
              sessionId: args.sessionId,
              markers: numbered(res.markers),
              count: res.count,
              markersPath: res.markersPath,
              ...(res.warning ? { warning: res.warning } : {}),
            });
          }
          const input = args.input!;
          requireInput(input);
          assertOutputAllowed(markersPath(input));
          const markers = editMarker(readMarkers(input), edit);
          const path = writeMarkers(input, markers);
          return okResponse({ markers: numbered(markers), count: markers.length, markersPath: path });
        }

        if (!args.label) throw new ScreencastError("Pass label for the new marker.");
        if (args.sessionId) {
          const res = addSessionMarker(store, args.sessionId, args.label, args.at);
          return okResponse({
            sessionId: args.sessionId,
            marker: { t: r3(res.t), label: cleanLabel(args.label) },
            count: res.count,
            markersPath: res.markersPath,
            ...(res.live ? { live: true } : {}),
            ...(res.warning ? { warning: res.warning } : {}),
          });
        }
        const input = args.input!;
        if (args.at === undefined) throw new ScreencastError("Pass at (video seconds) to mark a file.");
        requireInput(input);
        assertOutputAllowed(markersPath(input));
        const markers = insertMarker(readMarkers(input), { t: args.at, label: args.label, at: new Date().toISOString() });
        const path = writeMarkers(input, markers);
        return okResponse({
          marker: { t: r3(args.at), label: cleanLabel(args.label) },
          count: markers.length,
          markersPath: path,
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
