/** #565: what was made from a recording, newest first, with its edit spec. */
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { madeFrom, noteDerived } from "../utils/derived.js";

const root = mkdtempSync(join(tmpdir(), "sc-madefrom-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = (...p: string[]) => {
  const f = join(root, ...p);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, "x");
  return f;
};

describe("madeFrom (#565)", () => {
  it("lists outputs and their own outputs, newest first, with any .edit.json", () => {
    {
      const rec = file("recordings", "rec.mp4");
      const edit = file("edits", "edit.mp4");
      file("edits", "edit.mp4.edit.json");
      noteDerived("pipeline", rec, [edit], root);
      const until = Date.now() + 5;
      while (Date.now() < until) {
        /* a later note */
      }
      const gif = file("edits", "edit.gif");
      noteDerived("export_gif", edit, [gif], root);
      noteDerived("trim", join(root, "other.mp4"), [file("edits", "unrelated.mp4")], root);
      const got = madeFrom(rec, root);
      expect(got.map((o) => [o.tool, o.path])).toEqual([["export_gif", gif], ["pipeline", edit]]);
      expect(got[1]!.editSpec).toBe(`${edit}.edit.json`);
      expect(got[0]!.from).toBe(edit);
    }
  });
});
