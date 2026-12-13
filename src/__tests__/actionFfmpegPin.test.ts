// action.yml downloads the same SHA-256-pinned FFmpeg build that CI tests
// against (#491). The two pins are kept by hand; this keeps them in step.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("action.yml ffmpeg pin (#491)", () => {
  const ci = read(".github/workflows/ci.yml");
  const action = read("action.yml");

  it("matches the version and SHA-256 CI uses", () => {
    const ciVersion = /FFMPEG_VERSION:\s*"([^"]+)"/.exec(ci)?.[1];
    const ciSha = /FFMPEG_SHA256:\s*([0-9a-f]{64})/.exec(ci)?.[1];
    expect(ciVersion).toBeTruthy();
    expect(ciSha).toBeTruthy();
    expect(/\$ffVersion = '([^']+)'/.exec(action)?.[1]).toBe(ciVersion);
    expect(/\$ffSha256 = '([0-9a-f]{64})'/.exec(action)?.[1]).toBe(ciSha);
  });

  it("on ARM64 runners, downloads the BtbN build CI's arm64 leg pins (#596)", () => {
    for (const [ciKey, actionVar] of [["FFMPEG_ARM64_RELEASE", "armRelease"], ["FFMPEG_ARM64_ASSET", "armAsset"], ["FFMPEG_ARM64_SHA256", "armSha256"]]) {
      const pinned = new RegExp(`${ciKey}:\\s*(\\S+)`).exec(ci)?.[1];
      expect(pinned, ciKey).toBeTruthy();
      expect(new RegExp(`\\$${actionVar} = '([^']+)'`).exec(action)?.[1], actionVar).toBe(pinned);
    }
    expect(action).toMatch(/\$env:RUNNER_ARCH -eq 'ARM64'/);
  });

  it("falls back to @latest only when the version is not on npm, not on any npm error (#606)", () => {
    expect(action).toMatch(/if \(\$text -match 'E404'\) \{ \$missing = \$true; break \}/);
    expect(action).toMatch(/elseif \(\$missing\) \{ Write-Host "::warning::/);
    expect(action).toMatch(/else \{ throw "npm view \$candidate failed 3 times/);
  });

  it("no longer installs ffmpeg through Chocolatey", () => {
    expect(action).not.toMatch(/choco install/);
  });
});
