/**
 * Each pipeline step advertises the same option schemas as its standalone
 * tool (#309). Descriptions are ignored: steps leave them out to keep
 * tools/list small (#214). An option only one side has must be listed below
 * with its reason (#499), so a missing option is a decision, not an oversight.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const home = mkdtempSync(join(tmpdir(), "sc-parity-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { createServer } = await import("../server.js");

type Json = Record<string, unknown>;

/** Step op -> its tool, and step option -> tool option where they differ. */
const PAIRS: Record<string, { tool: string; rename?: Record<string, string> }> = {
  trim: { tool: "trim" },
  crop: { tool: "crop" },
  scale: { tool: "scale" },
  speed: { tool: "speed" },
  redact: { tool: "redact_region" },
  callout: { tool: "callout" },
  reframe: { tool: "reframe" },
  zoom: { tool: "zoom" },
  cut_idle: { tool: "cut_idle" },
  burn_subtitles: { tool: "burn_subtitles" },
  backdrop: { tool: "backdrop" },
  keystroke_overlay: { tool: "keystroke_overlay" },
  cursor: { tool: "cursor" },
  title_card: { tool: "title_card" },
  music: { tool: "music_bed" },
  narrate: { tool: "narrate" },
  export_preset: { tool: "export_preset" },
  export_gif: { tool: "export_gif" },
};
/** Deliberate differences, with the reason. */
const KNOWN: Record<string, string> = {
  // The step plans zoom only from clicks: "auto" and "changes" need an
  // analysis pass over the source that the pipeline does not run.
  "zoom.follow": "pipeline zoom follows clicks only",
  // In a step, keyframes is either given (non-empty) or replaced by follow.
  "zoom.keyframes": "a step's keyframes list may not be empty",
};
/** Tool options every step does without: the pipeline has one input and one
 * output, and its own dryRun. */
const PIPELINE_OWNS = ["input", "video", "output", "overwrite", "dryRun"];
/** Options only the tool has, with the reason the step does not. */
const TOOL_ONLY: Record<string, string> = {
  "trim.startMarker": "a step's times are on the video as it is at that step",
  "trim.endMarker": "a step's times are on the video as it is at that step",
  "trim.exact": "the pipeline always re-encodes, so a step's cut is always exact",
  "zoom.events": "the step reads the input's own event log",
  "cut_idle.useAudio": "the step uses audio whenever the source has it",
  "title_card.width": "a step's card takes the video's size",
  "title_card.height": "a step's card takes the video's size",
  "title_card.fps": "a step's card takes the video's frame rate",
  "export_gif.start": "a trim step does this",
  "export_gif.duration": "a trim step does this",
  "export_gif.startMarker": "a trim step does this",
  "export_gif.endMarker": "a trim step does this",
};
/** Options only the step has, with the reason the tool does not. */
const STEP_ONLY: Record<string, string> = {
  "redact.secrets": "the step can run the OCR scan itself; the tool takes regions from find_text",
  "redact.verify": "checks the output of the step's own secret scan, which the tool does not run (#564)",
  "burn_subtitles.transcribe": "the step can transcribe first; the tool takes a subtitle file",
  "title_card.at": "the tool makes a card on its own; the step joins it to the video",
  "narrate.fit": "the step can hold frames so a line finishes; the tool keeps the video's timing",
};
/** Steps with no standalone tool to match (#420 onward). */
const PIPELINE_ONLY = ["audio", "cut", "fade", "freeze", "reverse", "color", "transform", "enhance", "fps", "overlay", "text"];
/** The audio step bundles two tools' options. */
const AUDIO: Record<string, [string, string]> = { normalize: ["normalize_audio", "target"], denoise: ["denoise", "strength"] };

function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Json)
        .filter(([k]) => k !== "description" && k !== "$schema")
        .map(([k, x]) => [k, strip(x)]),
    );
  }
  return v;
}

describe("pipeline steps match their tools' schemas (#309)", () => {
  const tools = new Map<string, Json>();
  let steps: Json[] = [];

  beforeAll(async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    const client = new Client({ name: "parity", version: "0" });
    await client.connect(b);
    for (const t of (await client.listTools()).tools) tools.set(t.name, t.inputSchema as Json);
    const stepsSchema = ((tools.get("pipeline")!.properties as Json).steps as Json).items as Json;
    steps = (stepsSchema.anyOf ?? stepsSchema.oneOf) as Json[];
  });

  it("covers every step op", () => {
    const ops = steps.map((s) => ((s.properties as Json).op as Json).const as string).sort();
    expect(ops).toEqual([...Object.keys(PAIRS), ...PIPELINE_ONLY].sort());
  });

  it("gives every shared option the same schema", () => {
    const drift: string[] = [];
    for (const s of steps) {
      const props = s.properties as Json;
      const op = (props.op as Json).const as string;
      for (const [name, schema] of Object.entries(props)) {
        if (name === "op") continue;
        if (op === "audio" ? !AUDIO[name] : PIPELINE_ONLY.includes(op)) continue;
        const [tool, option] = op === "audio" ? AUDIO[name]! : [PAIRS[op]!.tool, PAIRS[op]!.rename?.[name] ?? name];
        const toolProp = (tools.get(tool)?.properties as Json | undefined)?.[option];
        if (toolProp === undefined || KNOWN[`${op}.${name}`]) continue;
        if (JSON.stringify(strip(schema)) !== JSON.stringify(strip(toolProp))) {
          drift.push(`${op}.${name} vs ${tool}.${option}:\n  step ${JSON.stringify(strip(schema))}\n  tool ${JSON.stringify(strip(toolProp))}`);
        }
      }
    }
    expect(drift.join("\n")).toBe("");
  });

  it("lists every option only one side has, and nothing that is no longer so (#499)", () => {
    const toolOnly: string[] = [];
    const stepOnly: string[] = [];
    for (const s of steps) {
      const props = s.properties as Json;
      const op = (props.op as Json).const as string;
      const pair = PAIRS[op];
      if (!pair) continue;
      const stepNames = Object.keys(props).filter((name) => name !== "op");
      const toolNames = Object.keys(tools.get(pair.tool)!.properties as Json);
      const asTool = (name: string): string => pair.rename?.[name] ?? name;
      for (const name of stepNames) if (!toolNames.includes(asTool(name))) stepOnly.push(`${op}.${name}`);
      const mapped = stepNames.map(asTool);
      for (const name of toolNames) if (!mapped.includes(name) && !PIPELINE_OWNS.includes(name)) toolOnly.push(`${op}.${name}`);
    }
    expect(toolOnly.sort(), "give each new one a reason in TOOL_ONLY, or add it to the step").toEqual(Object.keys(TOOL_ONLY).sort());
    expect(stepOnly.sort(), "give each new one a reason in STEP_ONLY, or add it to the tool").toEqual(Object.keys(STEP_ONLY).sort());
  });
});
