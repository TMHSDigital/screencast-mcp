/** The built entry point in CLI mode never builds the stdio server (#289). */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bundleProblem } from "./testUtils.js";

const ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

// The suite below runs the built file, so a missing or stale build must not
// pass for it (#503).
describe("dist/index.js", () => {
  it("is built from the current source", () => {
    expect(bundleProblem(ENTRY)).toBeNull();
  });
});

describe.skipIf(!existsSync(ENTRY))("entry point in CLI mode (#289)", () => {
  it("does not construct the stdio server (no toolset warning) and keeps the CLI exit code", () => {
    const res = spawnSync(process.execPath, [ENTRY, "--help"], {
      encoding: "utf8",
      env: { ...process.env, SCREENCAST_TOOLSETS: "no-such-toolset" },
      timeout: 30_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage:");
    expect(res.stderr).not.toContain("SCREENCAST_TOOLSETS");
  }, 30_000); // a blocking node start; under a loaded full run it can pass 5 s
});
