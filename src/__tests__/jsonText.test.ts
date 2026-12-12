/** User JSON saved with a UTF-8 BOM is read (#595). */
import { describe, it, expect } from "vitest";
import { parseJsonText } from "../utils/jsonText.js";
import { parseEditSpec } from "../utils/editSpec.js";
import { parseToolArgs } from "../cli.js";

const BOM = "﻿";

describe("JSON with a byte order mark", () => {
  it("parses with or without it", () => {
    expect(parseJsonText(`${BOM}{"a":1}`)).toEqual({ a: 1 });
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseJsonText(`${BOM}{`)).toThrow();
  });

  it("is accepted by call @file and edit specs", () => {
    expect(parseToolArgs("@args.json", () => `${BOM}{"input":"a.mp4"}`)).toEqual({ input: "a.mp4" });
    const spec = JSON.stringify({ version: 1, tool: "pipeline", source: { path: "a.mp4", size: 1, mtimeMs: 1 }, output: "o.mp4", steps: [{ op: "trim", start: 1, end: 2 }] });
    expect(parseEditSpec(`${BOM}${spec}`).steps).toHaveLength(1);
  });
});
