/**
 * The MCP client as the command line uses it (#501): call a tool, list the
 * tools, close. `record`, `call`, `review` and the setup wizard share these,
 * and tests pass a fake in their place. In a module of its own because cli.ts
 * imports setup.ts, so setup.ts cannot import them from cli.ts.
 */

export interface ToolResult {
  isError: boolean;
  text: string;
  structured: Record<string, unknown> | undefined;
}

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] };
}

/** What the CLI needs from an MCP client: call a tool, then close. Tests
 * pass a fake; the real one runs the server in this process. */
export interface ToolClient {
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Every registered tool (#495). Optional so a test fake can leave it out. */
  list?(): Promise<ToolInfo[]>;
  close(): Promise<void>;
}

/** Call a tool and return its structured result, or throw its error text. */
export async function mustCall(client: ToolClient, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.call(name, args);
  if (res.isError) throw new Error(`${name}: ${res.text}`);
  return res.structured ?? {};
}
