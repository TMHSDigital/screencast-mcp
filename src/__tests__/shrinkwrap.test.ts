/** #606: the npm package ships the tested tree as npm-shrinkwrap.json. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("package.yml shrinkwrap (#606)", () => {
  it("makes npm-shrinkwrap.json before npm pack and checks the tarball holds it", () => {
    const yml = readFileSync(join(root, ".github/workflows/package.yml"), "utf8");
    const wrap = yml.indexOf("npm shrinkwrap --ignore-scripts");
    const pack = yml.indexOf("npm pack --pack-destination");
    expect(wrap).toBeGreaterThan(-1);
    expect(wrap).toBeLessThan(pack);
    expect(yml).toContain("package/npm-shrinkwrap.json");
  });
  it("lists npm-shrinkwrap.json in files: npm pack leaves it out otherwise", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("npm-shrinkwrap.json");
  });
  it("keeps no shrinkwrap in the repo (it is made from the lockfile at pack time)", () => {
    expect(() => readFileSync(join(root, "npm-shrinkwrap.json"))).toThrow();
    expect(JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).lockfileVersion).toBe(3);
  });
});
