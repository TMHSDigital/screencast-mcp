/** #641: trim with no start (only end, or only endMarker) cuts from 0. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const calls: string[][] = [];
vi.mock("../utils/ffmpeg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/ffmpeg.js")>();
  return { ...actual, requireFfmpeg: () => ({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }) as never };
});
vi.mock("../utils/jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/jobs.js")>();
  return {
    ...actual,
    probeDuration: async () => 10,
    runEditJob: async (args: string[]) => {
      calls.push(args);
    },
  };
});
vi.mock("../utils/chapters.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/chapters.js")>();
  return {
    ...actual,
    markerSpan: async (_v: string, o: { start?: number; end?: number; endMarker?: string }) =>
      o.endMarker ? { end: 4 } : { ...(o.start !== undefined ? { start: o.start } : {}), ...(o.end !== undefined ? { end: o.end } : {}) },
  };
});

import { register } from "../tools/trim.js";
import { captureRegisteredTools } from "../server.js";

type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<{ isError?: boolean }>;
function trimHandler(): Handler {
  let h: Handler | undefined;
  const fake = { registerTool: (_n: string, _m: unknown, handler: Handler) => (h = handler) };
  captureRegisteredTools(fake as unknown as McpServer);
  register(fake as unknown as McpServer);
  return h!;
}

function seekOf(args: string[]): string | undefined {
  const i = args.indexOf("-ss");
  return i >= 0 ? args[i + 1] : undefined;
}

describe("trim without a start (#641)", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("end only cuts from the beginning", async () => {
    const res = await trimHandler()({ input: "package.json", end: 5, output: "out-641a.mp4", overwrite: true }, { signal: undefined });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(Number(seekOf(calls[0]!) ?? 0)).toBe(0);
    expect(calls[0]!.join(" ")).toMatch(/-t 5(\s|$)|-to 5(\s|$)/);
  });

  it("endMarker only cuts from the beginning to the marker", async () => {
    const res = await trimHandler()({ input: "package.json", endMarker: "bug", output: "out-641b.mp4", overwrite: true }, { signal: undefined });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(Number(seekOf(calls[0]!) ?? 0)).toBe(0);
    expect(calls[0]!.join(" ")).toMatch(/-t 4(\s|$)|-to 4(\s|$)/);
  });
});
