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
import { TOOL_REGISTRARS } from "./tools/index.js";

import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";
import { attachLogging, logMessage } from "./utils/logging.js";
import { CONFIRM_CAPTURE_ENV } from "./utils/consent.js";
import { trackClientRoots } from "./utils/roots.js";
import { assertArgPaths } from "./utils/argPaths.js";
import { errorResponse, ScreencastError } from "./utils/errors.js";
import { derivedOf, noteDerived } from "./utils/derived.js";
import { getStore } from "./context.js";
import { packageVersion } from "./utils/packageRoot.js";

// Read from package.json so the advertised version never drifts from it (the
// hardcoded string here had already fallen behind twice).
const version = packageVersion();

export function createServer(options: { toolsets?: string } = {}): McpServer {
  const selection = parseToolsets(options.toolsets ?? process.env.SCREENCAST_TOOLSETS);
  const confirm = process.env[CONFIRM_CAPTURE_ENV]?.trim().toLowerCase();
  if (confirm && !["auto", "1", "true", "yes", "on", "always", "0", "false", "no", "off", "never"].includes(confirm)) {
    console.error(`screencast-mcp: ${CONFIRM_CAPTURE_ENV}="${process.env[CONFIRM_CAPTURE_ENV]}" is not auto, always or off; every capture will ask first, as with always.`);
  }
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

  for (const register of TOOL_REGISTRARS) register(server);
  applyToolsets(tools, selection);
  registerResources(server);
  registerPrompts(server);
  // Confine caller-chosen output paths to the client's roots (#221).
  trackClientRoots(server);

  return server;
}

/** Note what a successful call made from a recording (#574), for delete_recording. */
function noteMadeFrom(tool: string, input: unknown, result: unknown): void {
  const r = result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
  if (!r || r.isError || !input || typeof input !== "object") return;
  const made = derivedOf(tool, input as Record<string, unknown>, r.structuredContent, (id) => getStore().get(id)?.outputPath);
  if (made) noteDerived(tool, made.source, made.outputs);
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
        const result = await handler(input, extra);
        noteMadeFrom(String(args[0]), input, result);
        return result;
      } catch (err) {
        // A ScreencastError is an expected refusal; anything else is a bug
        // or an unexpected failure: keep its stack where it can be found
        // (stderr is the MCP client's server log) and name the tool (#569).
        if (!(err instanceof ScreencastError) && !(err instanceof Error && err.name === "AbortError")) {
          const name = String(args[0]);
          const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
          process.stderr.write(`screencast-mcp: unexpected error in ${name}: ${stack}\n`);
          logMessage("error", `Unexpected error in ${name}`, { tool: name, stack });
        }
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
