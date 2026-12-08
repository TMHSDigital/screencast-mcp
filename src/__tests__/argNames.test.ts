// One name per concept across the tools (#489): the source video is `input`,
// the written file is reported as `outputPath`, and older names stay only as
// aliases beside the shared one.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";

interface Schema { properties?: Record<string, unknown>; required?: string[] }
interface Tool { name: string; inputSchema: Schema; outputSchema?: Schema }

let client: Client;
let tools: Tool[];

beforeAll(async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer({}).connect(serverSide);
  client = new Client({ name: "arg-names-test", version: "0.0.0" });
  await client.connect(clientSide);
  tools = (await client.listTools()).tools as Tool[];
});
afterAll(async () => client.close());

const props = (s?: Schema) => Object.keys(s?.properties ?? {});

describe("argument and result names (#489)", () => {
  it("takes the source video as input; video is only an optional alias of it", () => {
    const withVideo = tools.filter((t) => props(t.inputSchema).includes("video"));
    expect(withVideo.map((t) => t.name).sort()).toEqual(["music_bed", "narrate"]);
    for (const t of withVideo) {
      expect(props(t.inputSchema), t.name).toContain("input");
      expect(t.inputSchema.required ?? [], t.name).not.toContain("video");
      expect(t.inputSchema.required ?? [], t.name).not.toContain("input");
    }
  });

  it("reports the written file as outputPath beside any older result key", () => {
    for (const t of tools) {
      const out = props(t.outputSchema);
      if (out.includes("srtPath") || out.includes("outputs")) expect(out, t.name).toContain("outputPath");
    }
  });

  it("names a subtitle input only with the known names", () => {
    // translate_subtitles' source is a subtitle file, so it is its `input`.
    const known = new Set(["subtitles", "subtitleTracks", "srt", "transcript"]);
    const seen = tools.flatMap((t) =>
      props(t.inputSchema).filter((p) => /^(srt|subtitle|transcript|captions?)/i.test(p)).map((p) => `${t.name}.${p}`),
    );
    const odd = seen.filter((s) => !known.has(s.split(".")[1] ?? "") && !/subtitleLanguage|subtitleStyle|captionStyle|^title_card.subtitle$/.test(s));
    expect(odd).toEqual([]);
  });
});
