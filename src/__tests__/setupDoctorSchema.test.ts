/**
 * setup's `checklist` reads the doctor report field by field, and doctor's
 * output is loose, so a renamed or dropped field would silently blank a setup
 * line (#600). Here every path checklist reads is held to the output schema
 * the server lists for doctor, the way cliRecordSchemas holds record's reads
 * to the tools it calls.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";
import { checklist } from "../setup.js";

type Json = Record<string, unknown>;

let doctorSchema: Json;

beforeAll(async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createServer({ toolsets: "all" }).connect(serverSide);
  const client = new Client({ name: "setup-doctor-schema", version: "0" });
  await client.connect(clientSide);
  const doctor = (await client.listTools()).tools.find((t) => t.name === "doctor");
  doctorSchema = (doctor?.outputSchema ?? {}) as Json;
  await client.close();
}, 30_000); // the first connect imports every tool module, slow under a loaded full run

/** A schema with its union of null and one object narrowed to the object. */
function deref(schema: Json | null): Json | null {
  if (schema === null) return null;
  const alts = (schema.anyOf ?? schema.oneOf) as Json[] | undefined;
  if (!alts) return schema;
  return alts.map(deref).find((a) => a !== null && a.type !== "null") ?? null;
}

/** The schema at a dotted path, following open objects (env is a record), or
 * null when nothing there declares the path. */
function schemaAt(root: Json, path: string): Json | null {
  let schema: Json | null = root;
  for (const key of path.split(".")) {
    schema = deref(schema);
    if (schema === null) return null;
    const props = schema.properties as Record<string, Json> | undefined;
    if (props && key in props) schema = props[key] ?? null;
    else if (schema.additionalProperties && typeof schema.additionalProperties === "object") schema = schema.additionalProperties as Json;
    else return null;
  }
  return schema;
}

/** `value` with every property read recorded as a dotted path; objects are
 * wrapped too, so nested reads are caught. */
function recording<T extends object>(value: T, seen: string[], prefix = ""): T {
  return new Proxy(value, {
    get(target, key, receiver) {
      // `then` is an await checking whether something is a promise.
      if (typeof key !== "string" || key === "then") return Reflect.get(target, key, receiver);
      const path = prefix === "" ? key : `${prefix}.${key}`;
      seen.push(path);
      const got: unknown = Reflect.get(target, key, receiver);
      return got !== null && typeof got === "object" && !Array.isArray(got) ? recording(got, seen, path) : got;
    },
  });
}

const report = {
  ok: true,
  problems: [],
  server: { version: "1.0.0", node: "v22.10.0", platform: "win32", arch: "x64" },
  ffmpeg: { found: true, path: "C:/ffmpeg/bin/ffmpeg.exe", version: "8.0", major: 8, meetsFfmpeg8: true },
  ffprobe: { found: true, path: "C:/ffmpeg/bin/ffprobe.exe", version: "8.0", major: 8 },
  devices: { gdigrab: true, dshow: true },
  wgc: { available: true },
  ocr: { available: true, language: "en-US", languages: ["en-US"] },
  tts: { available: true, voices: ["Microsoft David (en-US)"] },
  whisper: { filter: true, model: "C:/models/ggml-base.en.bin", source: "folder", modelsFolder: "C:/models" },
  env: {},
};

describe("checklist reads only fields doctor declares (#600)", () => {
  it("declares every path checklist reads", () => {
    const seen: string[] = [];
    checklist(recording(report, seen), {}, "win32");
    // No model in the report: the checklist falls back to the env var.
    checklist(recording({ ...report, whisper: { ...report.whisper, model: null }, env: { SCREENCAST_WHISPER_MODEL: "C:/m.bin" } }, seen), {}, "win32");

    const undeclared = [...new Set(seen)].filter((path) => schemaAt(doctorSchema, path) === null);
    expect(undeclared).toEqual([]);

    // The paths that made the test worth writing: doctor returns them and
    // setup reads them, so both sides have to know them (#600).
    for (const path of ["tts.available", "whisper.model", "whisper.source", "env.SCREENCAST_WHISPER_MODEL"]) {
      expect(seen).toContain(path);
    }
  });
});
