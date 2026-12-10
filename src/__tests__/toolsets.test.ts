/**
 * Opt-in toolsets, server instructions, and the tools/list size budget (#214).
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseToolsets, serverInstructions, TOOLSETS, toolsetOf } from "../utils/toolsets.js";

const home = mkdtempSync(join(tmpdir(), "sc-toolsets-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

/**
 * Budget for the default tools/list, in bytes of compact JSON (~4 bytes per
 * token). It was 83.4 KB before #214 and about 71 KB after; 0.45.0's six new
 * tools (save_replay, bug_report, backdrop, keystroke_overlay, add_marker,
 * chapters) took it to about 84.4 KB, and 0.46.0's index_recording,
 * search_recording, step_guide, cut_by_transcript, and pipeline recipes to
 * about 91 KB, and 0.47.0's cursor, narrate, pause/resume_recording,
 * list_video_devices, and the GPU/webcam options to about 97.6 KB, and the
 * later delete_recording, still-image inputs, library search and focus events
 * to about 99.1 KB, and ranged speed (a range schema in speed, cut_idle and
 * pipeline), hotkeys, elements and text waits to about 100.7 KB, and the
 * compose tool to about 102.5 KB, translate_subtitles with chapters'
 * subtitleTracks to about 103.9 KB, pipeline fromEdit to about 104 KB, and
 * 0.51's perf_overlay tool to about 106.3 KB, and the pipeline title_card
 * step (#367) to about 107.2 KB, and alwaysOnTop with automatic window
 * backends on four capture tools to about 107.7 KB, and stop_recording's
 * preview (#414) to about 108.1 KB. The editing-parity ops (#417-#430)
 * grow it on purpose: fade, freeze and reverse (#420) to about 108.9 KB,
 * color (#418) to about 109.7 KB,
 * transform and enhance (#419) to about 110.4 KB,
 * speed ramps, interpolation and fps (#421) to about 111 KB,
 * audio mixing (#426) to about 112.1 KB,
 * word-by-word captions (#424) to about 112.6 KB,
 * overlay layers with keyframes (#422) to about 114.7 KB,
 * webcam framing (#425) to about 115.3 KB,
 * text items and richer title cards (#423) to about 116.9 KB,
 * encode on pipeline and convert (#428) to about 118.4 KB,
 * preview renders (#430) to about 118.8 KB,
 * thumbnails (#429) to about 119.5 KB,
 * tracked redaction (#427) to about 119.8 KB,
 * the timeline tool (#417) to about 123.8 KB,
 * the pipeline cut op (#375, in both pipeline and timeline steps) to about 124.2 KB,
 * pipeline retarget (#403) to about 124.3 KB,
 * marker windows on trim, export_gif and bug_report (#402) to about 124.9 KB,
 * the text step's fontFile (#439, in pipeline and timeline steps) to about 125.1 KB,
 * ignoreRegions on wait_for_change and screen_diff (#400) to about 125.75 KB,
 * the OCR language on find_text and index_recording (#379) to about 125.95 KB,
 * the enhance step's stabilizer `method` (#432) to about 126.05 KB,
 * `qr` on title cards (#434, in title_card and the pipeline and timeline steps) to about 126.8 KB,
 * and, by the maintainer's decision, to 132 KB for the `input` alias and
 * result names (#489) and marker editing (#466). Leaving out the
 * JSON Schema dialect line (#497) took it from 127.85 KB to 121.5 KB.
 * Raise it only deliberately,
 * after trying to say the new thing in fewer words; SCREENCAST_TOOLSETS trims
 * it per client.
 */
const TOOLS_LIST_BUDGET_BYTES = 132_000;

const manifest = JSON.parse(readFileSync(join(process.cwd(), "mcp-tools.json"), "utf8")) as Array<{
  name: string;
  toolset?: string;
  appOnly?: boolean;
}>;

async function connect(toolsets?: string) {
  const { createServer } = await import("../server.js");
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer({ toolsets }).connect(serverSide);
  const client = new Client({ name: "toolsets-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("parseToolsets", () => {
  it("enables everything when unset, empty, or all", () => {
    for (const v of [undefined, "", " ", "all", "ALL", "capture,all"]) {
      const s = parseToolsets(v);
      expect(s.all).toBe(true);
      expect(s.enabled).toEqual(Object.keys(TOOLSETS));
    }
  });
  it("selects the named toolsets plus core, ignoring case and spaces", () => {
    const s = parseToolsets(" Capture , watch ");
    expect(s.enabled).toEqual(["core", "capture", "watch"]);
    expect(s.all).toBe(false);
    expect(s.unknown).toEqual([]);
  });
  it("reports unknown names, and falls back to all when nothing known is named", () => {
    expect(parseToolsets("capture,bogus").unknown).toEqual(["bogus"]);
    // #504: core alone is the smallest valid choice, not a typo.
    expect(parseToolsets("core")).toEqual({ enabled: ["core"], unknown: [], all: false });
    expect(parseToolsets("core,typo")).toEqual({ enabled: ["core"], unknown: ["typo"], all: false });
    expect(parseToolsets("constructor")).toMatchObject({ all: true, unknown: ["constructor"] });
    const typo = parseToolsets("captur");
    expect(typo.all).toBe(true);
    expect(typo.unknown).toEqual(["captur"]);
  });
});

describe("toolset membership", () => {
  it("puts every tool in exactly one toolset, matching mcp-tools.json", () => {
    const all = Object.values(TOOLSETS).flat();
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual(manifest.map((t) => t.name).sort());
    for (const t of manifest) expect(t.toolset, t.name).toBe(toolsetOf(t.name));
  });
});

describe("server instructions", () => {
  it("are sent at initialize and map the workflow", async () => {
    const client = await connect();
    try {
      const text = client.getInstructions() ?? "";
      expect(text).toMatch(/pipeline/);
      expect(text).toMatch(/start_recording/);
      expect(text).toMatch(/redact/);
      expect(text).not.toMatch(/Enabled toolsets/);
      expect(text.length).toBeLessThan(2_500);
    } finally {
      await client.close();
    }
  }, 30_000); // the first connect imports every tool module, slow under a loaded full run
  it("name the enabled toolsets and skip the disabled ones", () => {
    const text = serverInstructions(parseToolsets("capture"));
    expect(text).toMatch(/Enabled toolsets: core, capture/);
    expect(text).not.toMatch(/pipeline/);
  });
  it.each(Object.keys(TOOLSETS))("name only loaded tools with %s alone (#506)", (set) => {
    const selection = parseToolsets(set);
    const on = new Set<string>(selection.enabled.flatMap((t) => [...TOOLSETS[t]]));
    // The pipeline's step list names steps, not tools.
    const text = serverInstructions(selection).replace(/\(steps: [^)]*\)/, "");
    const named = Object.values(TOOLSETS).flat().filter((tool) => new RegExp(`\\b${tool}\\b`).test(text));
    expect(named.filter((tool) => !on.has(tool))).toEqual([]);
  });
});

describe("tools/list", () => {
  it(`stays within the ${TOOLS_LIST_BUDGET_BYTES}-byte budget by default`, async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      const bytes = JSON.stringify({ tools }).length;
      expect(bytes, `tools/list is ${bytes} bytes`).toBeLessThanOrEqual(TOOLS_LIST_BUDGET_BYTES);
    } finally {
      await client.close();
    }
  });

  it("leaves out the JSON Schema dialect line, which no keyword here needs (#497)", async () => {
    const client = await connect();
    try {
      const text = JSON.stringify((await client.listTools()).tools);
      // 122 copies of the draft-07 URL were 6.4 KB of the list. Without
      // $schema MCP reads a schema as 2020-12, which means the same as
      // draft-07 unless one of these keywords appears; if one does, keep the
      // dialect line (stripSchemaDialect in src/server.ts).
      expect(text).not.toContain('"$schema"');
      expect(text).not.toMatch(/"(\$ref|\$defs|definitions|dependencies|additionalItems|prefixItems|\$recursiveRef|\$dynamicRef)"|"items":\[/);
    } finally {
      await client.close();
    }
  });

  it("registers exactly the tools TOOLSETS names (#500)", async () => {
    // A tool missing from TOOLSETS already fails at startup; this catches a
    // TOOLSETS entry whose tool is not in src/tools/index.ts.
    const client = await connect();
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      // App-only tools (drawn by an MCP App) are registered but not listed.
      const appOnly = new Set(manifest.filter((t) => t.appOnly).map((t) => t.name));
      expect(names).toEqual(Object.values(TOOLSETS).flat().filter((n) => !appOnly.has(n)).sort());
    } finally {
      await client.close();
    }
  });

  it("lists only the selected toolsets, and the rest cannot be called", async () => {
    const client = await connect("capture");
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual([...TOOLSETS.core, ...TOOLSETS.capture].sort());
      const res = await client.callTool({ name: "pipeline", arguments: { input: "x.mp4", steps: [] } });
      expect(res.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
