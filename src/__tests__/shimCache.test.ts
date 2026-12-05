/** #393: C# shims compile once and load from a cached DLL afterwards. */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTypeCached, runPowerShell } from "../utils/powershell.js";
import { enumScript } from "../utils/windows.js";
import { pinScript, restoreScript } from "../utils/windowControl.js";
import { monitorScript } from "../utils/monitors.js";
import { dxgiScript } from "../utils/gpu.js";

const SRC = "public class ScProbe393{public static int Two(){return 2;}}";

describe("addTypeCached", () => {
  it("names the DLL by a hash of the source, so an edited shim gets a new file", () => {
    const a = addTypeCached(SRC, "Probe", "C:\\c");
    const b = addTypeCached(SRC.replace("2;", "3;"), "Probe", "C:\\c");
    const name = (s: string) => /'Probe-([0-9a-f]{12})\.dll'/.exec(s)?.[1];
    expect(name(a)).toBeTruthy();
    expect(name(a)).not.toBe(name(b));
    expect(addTypeCached(SRC, "Probe", "C:\\c")).toBe(a);
  });
  it("falls back to an in-memory compile and never quotes the cache path", () => {
    const s = addTypeCached(SRC, "Probe", "C:\\it's here");
    expect(s).toContain("if(-not $__ok){Add-Type -TypeDefinition $__src}");
    expect(s).not.toContain("it's here");
    expect(() => addTypeCached('x\n"@\ny', "Probe", "C:\\c")).toThrow(/terminator/);
  });
  it("is used by window enumeration and window control", () => {
    expect(enumScript("C:\\c")).toMatch(/'WinShim-[0-9a-f]{12}\.dll'/);
    expect(enumScript("C:\\c")).not.toContain("Get-Process -Id");
    expect(restoreScript(1)).toMatch(/'ScWin-[0-9a-f]{12}\.dll'/);
    expect(pinScript(1, 2, "f")).toMatch(/'ScWin-[0-9a-f]{12}\.dll'/);
  });
  it("is used by the monitor and DXGI queries (#472)", () => {
    expect(monitorScript("C:\\c")).toMatch(/'DpiShim-[0-9a-f]{12}\.dll'/);
    expect(dxgiScript("C:\\c")).toMatch(/'ScDxgi-[0-9a-f]{12}\.dll'/);
    // No bare inline compile left beside the cached loader.
    for (const s of [monitorScript("C:\\c"), dxgiScript("C:\\c")]) expect(s).not.toMatch(/Add-Type (-TypeDefinition )?@"/);
  });
  it.skipIf(process.platform !== "win32")("compiles once, then loads the cached DLL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shim-"));
    try {
      const script = addTypeCached(SRC, "Probe", dir) + "[ScProbe393]::Two()";
      expect((await runPowerShell(script, "probe")).trim()).toBe("2");
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^Probe-[0-9a-f]{12}\.dll$/);
      expect((await runPowerShell(script, "probe")).trim()).toBe("2");
      expect(readdirSync(dir)).toEqual(files);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
