/** #393: C# shims compile once and load from a cached DLL afterwards. */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTypeCached, runPowerShell } from "../utils/powershell.js";
import { enumScript } from "../utils/windows.js";
import { pinScript, restoreScript } from "../utils/windowControl.js";
import { monitorScript } from "../utils/monitors.js";
import { dxgiScript } from "../utils/gpu.js";
import { buildHookScript, hookSource } from "../utils/events.js";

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

describe("the input hook's C# assets (#501)", () => {
  it("fills every placeholder, in the hook script too", () => {
    const events = hookSource("ScEvents.cs", { TYPING_GRAIN_MS: 250, TYPING_GAP_MS: 900, MISSED_INPUT_MS: 1500, MOVE_SAMPLE_MS: 100 });
    expect(events).toContain("public static class ScEvents");
    expect(events).toContain("double g=250;");
    expect(events).not.toMatch(/__[A-Z_]+__/);
    expect(events).not.toContain("\r");
    expect(hookSource("ScElems.cs")).toContain("public static class ScElems");
    const script = buildHookScript("C:/rec/x.events.raw", "masked", 7, { elements: true, focus: "title", hotkeys: true }, "C:\\c");
    expect(script).toMatch(/'ScEvents-[0-9a-f]{12}\.dll'/);
    expect(script).toMatch(/'ScElems-[0-9a-f]{12}\.dll'/);
    expect(script).not.toMatch(/__(SCEVENTS|SCELEMS|ELEMS|PATH|MODE|PARENT|ROTATE|FOCUS|HOTKEYS|[A-Z]+_MS)__/);
  });

  // Compiles and loads both types only: nothing calls ScEvents.Run, so no
  // input hook is installed.
  it.skipIf(process.platform !== "win32")("compiles both C# helpers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-cs-"));
    try {
      const events = hookSource("ScEvents.cs", { TYPING_GRAIN_MS: 250, TYPING_GAP_MS: 900, MISSED_INPUT_MS: 1500, MOVE_SAMPLE_MS: 100 });
      const script = [
        addTypeCached(events, "ScEvents", dir),
        "Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase",
        "$refs=@([System.Windows.Automation.AutomationElement].Assembly.Location,[System.Windows.Automation.ControlType].Assembly.Location,[System.Windows.Point].Assembly.Location)",
        addTypeCached(hookSource("ScElems.cs"), "ScElems", dir, { referencedAssemblies: "$refs" }),
        "[ScEvents].Name + ' ' + [ScElems].Name",
        // Letters keep their fixed names; a punctuation key gets its layout's character (#607).
        "[ScEvents]::KeyName(0x41,[IntPtr]::Zero)",
        "$o=[ScEvents]::KeyName(0xBA,[IntPtr]::Zero); if($o -and $o.Length -eq 1){'oem-ok'}else{'oem-bad:'+$o}",
      ].join("\n");
      // Too long for one command line, as the real hook is: run it from a file.
      const file = join(dir, "compile.ps1");
      writeFileSync(file, script, "utf8");
      expect((await runPowerShell(`Invoke-Expression ([IO.File]::ReadAllText('${file}'))`, "hook compile", { timeoutMs: 80_000 })).trim().split(/\r?\n/)).toEqual(["ScEvents ScElems", "A", "oem-ok"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
