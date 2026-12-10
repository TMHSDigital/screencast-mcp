/**
 * Builds the MCP server with every tool, resource, and prompt registered, but
 * no transport: index.ts connects it over stdio, and the tool-layer tests
 * connect it in memory (#192).
 */
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import {
  parseToolsets,
  serverInstructions,
  SELECTABLE_TOOLSETS,
  toolsetOf,
  type ToolsetSelection,
} from "./utils/toolsets.js";

import { register as registerStartRecording } from "./tools/startRecording.js";
import { register as registerStopRecording } from "./tools/stopRecording.js";
import { register as registerDeleteRecording } from "./tools/deleteRecording.js";
import { register as registerSaveReplay } from "./tools/saveReplay.js";
import { register as registerPauseRecording } from "./tools/pauseRecording.js";
import { register as registerResumeRecording } from "./tools/resumeRecording.js";
import { register as registerListVideoDevices } from "./tools/listVideoDevices.js";
import { register as registerListSessions } from "./tools/listSessions.js";
import { register as registerGetSession } from "./tools/getSession.js";
import { register as registerReadEvents } from "./tools/readEvents.js";
import { register as registerAddMarker } from "./tools/addMarker.js";
import { register as registerChapters } from "./tools/chapters.js";
import { register as registerReviewRecording } from "./tools/reviewRecording.js";
import { register as registerScreenshot } from "./tools/screenshot.js";
import { register as registerSampleFrames } from "./tools/sampleFrames.js";
import { register as registerContactSheet } from "./tools/contactSheet.js";
import { register as registerScreenDiff } from "./tools/screenDiff.js";
import { register as registerWaitForChange } from "./tools/waitForChange.js";
import { register as registerFindText } from "./tools/findText.js";
import { register as registerIndexRecording } from "./tools/indexRecording.js";
import { register as registerSearchRecording } from "./tools/searchRecording.js";
import { register as registerGetMediaInfo } from "./tools/getMediaInfo.js";
import { register as registerTrim } from "./tools/trim.js";
import { register as registerConcat } from "./tools/concat.js";
import { register as registerConvert } from "./tools/convert.js";
import { register as registerExportGif } from "./tools/exportGif.js";
import { register as registerCrop } from "./tools/crop.js";
import { register as registerScale } from "./tools/scale.js";
import { register as registerSpeed } from "./tools/speed.js";
import { register as registerOverlay } from "./tools/overlay.js";
import { register as registerCompose } from "./tools/compose.js";
import { register as registerPerfOverlay } from "./tools/perfOverlay.js";
import { register as registerTranslateSubtitles } from "./tools/translateSubtitles.js";
import { register as registerCallout } from "./tools/callout.js";
import { register as registerKeystrokeOverlay } from "./tools/keystrokeOverlay.js";
import { register as registerCursor } from "./tools/cursor.js";
import { register as registerBackdrop } from "./tools/backdrop.js";
import { register as registerCompress } from "./tools/compress.js";
import { register as registerExtractAudio } from "./tools/extractAudio.js";
import { register as registerNormalizeAudio } from "./tools/normalizeAudio.js";
import { register as registerDenoise } from "./tools/denoise.js";
import { register as registerTranscribe } from "./tools/transcribe.js";
import { register as registerBurnSubtitles } from "./tools/burnSubtitles.js";
import { register as registerClip } from "./tools/clip.js";
import { register as registerCutIdle } from "./tools/cutIdle.js";
import { register as registerCutByTranscript } from "./tools/cutByTranscript.js";
import { register as registerRedactRegion } from "./tools/redactRegion.js";
import { register as registerListAudioDevices } from "./tools/listAudioDevices.js";
import { register as registerListTargets } from "./tools/listTargets.js";
import { register as registerDoctor } from "./tools/doctor.js";
import { register as registerXfadeTransition } from "./tools/xfadeTransition.js";
import { register as registerAssembleHighlights } from "./tools/assembleHighlights.js";
import { register as registerTitleCard } from "./tools/titleCard.js";
import { register as registerMusicBed } from "./tools/musicBed.js";
import { register as registerNarrate } from "./tools/narrate.js";
import { register as registerReframe } from "./tools/reframe.js";
import { register as registerZoom } from "./tools/zoom.js";
import { register as registerPipeline } from "./tools/pipeline.js";
import { register as registerTimeline } from "./tools/timeline.js";
import { register as registerExportPreset } from "./tools/exportPreset.js";
import { register as registerBugReport } from "./tools/bugReport.js";
import { register as registerStepGuide } from "./tools/stepGuide.js";
import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";
import { attachLogging } from "./utils/logging.js";
import { trackClientRoots } from "./utils/roots.js";
import { assertArgPaths } from "./utils/argPaths.js";
import { errorResponse } from "./utils/errors.js";
import { packageVersion } from "./utils/packageRoot.js";

// Read from package.json so the advertised version never drifts from it (the
// hardcoded string here had already fallen behind twice).
const version = packageVersion();

export function createServer(options: { toolsets?: string } = {}): McpServer {
  const selection = parseToolsets(options.toolsets ?? process.env.SCREENCAST_TOOLSETS);
  if (selection.unknown.length > 0) {
    console.error(
      `screencast-mcp: ignoring unknown SCREENCAST_TOOLSETS entries: ${selection.unknown.join(", ")} ` +
        `(known: all, ${SELECTABLE_TOOLSETS.join(", ")})`,
    );
  }
  const server = new McpServer(
    {
      name: "screencast-mcp",
      version,
    },
    // ffmpeg warnings and capture events are sent as log messages (#222).
    // The instructions carry the workflow map so tool descriptions stay short (#214).
    { capabilities: { logging: {} }, instructions: serverInstructions(selection) },
  );
  attachLogging(server);
  stripSchemaDialect(server);
  const tools = captureRegisteredTools(server);

  registerStartRecording(server);
  registerStopRecording(server);
  registerDeleteRecording(server);
  registerPauseRecording(server);
  registerResumeRecording(server);
  registerSaveReplay(server);
  registerListSessions(server);
  registerGetSession(server);
  registerReadEvents(server);
  registerAddMarker(server);
  registerReviewRecording(server);
  registerScreenshot(server);
  registerSampleFrames(server);
  registerContactSheet(server);
  registerScreenDiff(server);
  registerWaitForChange(server);
  registerFindText(server);
  registerIndexRecording(server);
  registerSearchRecording(server);
  registerGetMediaInfo(server);
  registerTrim(server);
  registerConcat(server);
  registerConvert(server);
  registerExportGif(server);
  registerCrop(server);
  registerScale(server);
  registerSpeed(server);
  registerOverlay(server);
  registerCompose(server);
  registerPerfOverlay(server);
  registerTranslateSubtitles(server);
  registerCallout(server);
  registerKeystrokeOverlay(server);
  registerCursor(server);
  registerBackdrop(server);
  registerCompress(server);
  registerExtractAudio(server);
  registerNormalizeAudio(server);
  registerDenoise(server);
  registerTranscribe(server);
  registerBurnSubtitles(server);
  registerChapters(server);
  registerClip(server);
  registerCutIdle(server);
  registerCutByTranscript(server);
  registerRedactRegion(server);
  registerListAudioDevices(server);
  registerListVideoDevices(server);
  registerListTargets(server);
  registerDoctor(server);
  registerXfadeTransition(server);
  registerAssembleHighlights(server);
  registerTitleCard(server);
  registerMusicBed(server);
  registerNarrate(server);
  registerReframe(server);
  registerZoom(server);
  registerPipeline(server);
  registerTimeline(server);
  registerExportPreset(server);
  registerBugReport(server);
  registerStepGuide(server);
  applyToolsets(tools, selection);
  registerResources(server);
  registerPrompts(server);
  // Confine caller-chosen output paths to the client's roots (#221).
  trackClientRoots(server);

  return server;
}

/** Records every tool registered from here on, by name, so toolsets can
 * remove the ones not selected (#214), and checks every call's path
 * arguments before its handler runs (network paths, input confinement).
 * Whatever a handler throws becomes an error result here, once, for every
 * tool (#500), so no handler needs its own try/catch for that. */
export function captureRegisteredTools(server: McpServer): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  server.registerTool = ((...args: unknown[]) => {
    const last = args.length - 1;
    const handler = args[last] as (input: unknown, extra: unknown) => unknown;
    args[last] = async (input: unknown, extra: unknown) => {
      try {
        assertArgPaths(input);
        return await handler(input, extra);
      } catch (err) {
        return errorResponse(err);
      }
    };
    const tool = register(...args);
    tools.set(args[0] as string, tool);
    return tool;
  }) as typeof server.registerTool;
  return tools;
}

/** Lists every tool schema without its `$schema` line (#497): the SDK puts
 * the draft-07 URL in each input and output schema, 6.4 KB of a 128 KB list
 * sent to every session. MCP reads a schema without one as 2020-12, which
 * validates exactly as draft-07 for the keywords these schemas use (the
 * tools/list test fails if a keyword whose meaning differs ever appears).
 * Wraps the handler the SDK installs, through the public setRequestHandler. */
export function stripSchemaDialect(server: McpServer): void {
  const low = server.server;
  const set = low.setRequestHandler.bind(low) as (schema: unknown, handler: (...a: unknown[]) => unknown) => void;
  low.setRequestHandler = ((schema: unknown, handler: (...a: unknown[]) => unknown) => {
    if (schema !== ListToolsRequestSchema) return set(schema, handler);
    return set(schema, async (...a: unknown[]) => {
      const result = (await handler(...a)) as ListToolsResult;
      return {
        ...result,
        tools: result.tools.map((t) => ({
          ...t,
          inputSchema: dropKey(t.inputSchema, "$schema"),
          ...(t.outputSchema && { outputSchema: dropKey(t.outputSchema, "$schema") }),
        })),
      };
    });
  }) as typeof low.setRequestHandler;
}

function dropKey<T extends object>(o: T, key: string): T {
  const { [key]: _drop, ...rest } = o as Record<string, unknown>;
  return rest as T;
}

/** Removes the tools outside the selected toolsets: they are not listed and
 * cannot be called. Every tool must belong to a toolset. */
function applyToolsets(tools: Map<string, RegisteredTool>, selection: ToolsetSelection): void {
  for (const [name, tool] of tools) {
    const set = toolsetOf(name);
    if (!set) throw new Error(`Tool "${name}" belongs to no toolset; add it to TOOLSETS in src/utils/toolsets.ts.`);
    if (!selection.enabled.includes(set)) tool.remove();
  }
}
