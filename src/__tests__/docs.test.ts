/**
 * Docs drift guard (#202). mcp-tools.json, the README tool and toolset tables,
 * the home page tool tables, docs/tools/, llms.txt, the sitemap, and the
 * workflow pages are all generated from the live tool registry by
 * scripts/build-tool-docs.mjs (`npm run docs`). This test regenerates them
 * in memory from src/ and fails when a committed copy differs, so a tool
 * added, renamed, or re-described without `npm run docs` cannot ship stale
 * docs. The checks below that keep hand-written pages honest stay as they were.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { defined } from "./testUtils.js";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createServer } from "../server.js";
import { toolsetOf } from "../utils/toolsets.js";
import { MCP_APPS_EXTENSION, MCP_APP_MIME } from "../utils/player.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// A plain .mjs build helper: imported by URL, typed by hand.
interface Tool {
  name: string;
}
const toolDocs = (await import(pathToFileURL(join(root, "scripts", "tool-docs.mjs")).href)) as {
  collectTools: (create: typeof createServer, setOf: typeof toolsetOf, apps: { extension: string; mime: string }) => Promise<Tool[]>;
  buildAll: (o: { tools: Tool[]; root: string }) => Map<string, string>;
  staleFiles: (files: Map<string, string>, root: string) => string[];
  outputRowsOf: (t: Tool) => Array<{ name: string; description: string }>;
};
const outputDocs = (await import(pathToFileURL(join(root, "scripts", "output-docs.mjs")).href)) as {
  COMMON_OUTPUT_DOCS: Record<string, string>;
  OUTPUT_DOCS: Record<string, Record<string, string>>;
};

let tools: Tool[] = [];
let files = new Map<string, string>();
beforeAll(async () => {
  tools = await toolDocs.collectTools(createServer, toolsetOf, { extension: MCP_APPS_EXTENSION, mime: MCP_APP_MIME });
  files = toolDocs.buildAll({ tools, root });
});

const registered = (
  JSON.parse(readFileSync(join(root, "mcp-tools.json"), "utf8")) as Array<{
    name: string;
  }>
).map((t) => t.name);

describe("generated docs are fresh (#202)", () => {
  it("every generated file matches a regeneration from the registry (run `npm run docs`)", () => {
    const stale = toolDocs.staleFiles(files, root);
    expect(stale, `stale generated files; run \`npm run docs\`:\n${stale.join("\n")}`).toEqual([]);
  });
  // Output schemas carry no descriptions (tools/list has a size budget), so
  // the tool pages take them from scripts/output-docs.mjs.
  it("describes every output field a tool page lists, with no entry for a field that is gone", () => {
    const blank: string[] = [];
    const listed = new Set<string>();
    const commonUsed = new Set<string>();
    for (const tool of tools) {
      for (const row of toolDocs.outputRowsOf(tool)) {
        listed.add(`${tool.name}.${row.name}`);
        if (!row.description) blank.push(`${tool.name}.${row.name}`);
        if (!outputDocs.OUTPUT_DOCS[tool.name]?.[row.name] && outputDocs.COMMON_OUTPUT_DOCS[row.name]) commonUsed.add(row.name);
      }
    }
    expect(blank, "add these to scripts/output-docs.mjs").toEqual([]);
    const gone = Object.entries(outputDocs.OUTPUT_DOCS).flatMap(([tool, fields]) => Object.keys(fields).map((name) => `${tool}.${name}`).filter((key) => !listed.has(key)));
    expect(gone, "remove these from scripts/output-docs.mjs").toEqual([]);
    expect(Object.keys(outputDocs.COMMON_OUTPUT_DOCS).filter((name) => !commonUsed.has(name)), "unused common entries").toEqual([]);
  });
  it("covers every registered tool with a page, a README row, and a home-page row", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([...registered].sort());
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const home = readFileSync(join(root, "docs", "index.html"), "utf8");
    const homeRows = [...home.matchAll(/<td><code><a href="tools\/([a-z_]+)\.html">/g)].map((m) => defined(m[1]));
    const readmeRows = [...readme.matchAll(/^\| \[`([a-z_]+)`\]\(/gm)].map((m) => defined(m[1]));
    for (const name of registered) {
      expect(existsSync(join(root, "docs", "tools", `${name}.html`)), `docs/tools/${name}.html`).toBe(true);
    }
    expect([...homeRows].sort()).toEqual([...registered].sort());
    expect([...readmeRows].sort()).toEqual([...registered].sort());
  });
});

// The workflow recipes (#129) reference tools by name in their call lists and
// link to each other and to media files; keep both honest.
const pages = [
  // 404.html links by absolute path and is not a page to index.
  ...readdirSync(join(root, "docs")).filter((f) => f !== "404.html"),
  ...readdirSync(join(root, "docs", "workflows")).map((f) => `workflows/${f}`),
  ...(existsSync(join(root, "docs", "tools")) ? readdirSync(join(root, "docs", "tools")).map((f) => `tools/${f}`) : []),
].filter((p) => p.endsWith(".html"));

describe("docs pages", () => {
  it("every relative link, image, stylesheet, and script resolves to a file", () => {
    const broken: string[] = [];
    for (const page of pages) {
      const src = readFileSync(join(root, "docs", page), "utf8");
      for (const [, ref] of src.matchAll(/(?:href|src)="([^"#]*)"/g)) {
        if (!ref || /^(https?:|data:|mailto:)/.test(ref)) continue;
        const target = join(root, "docs", dirname(page), ref);
        if (!existsSync(ref.endsWith("/") ? join(target, "index.html") : target)) broken.push(`${page} -> ${ref}`);
      }
    }
    expect(broken).toEqual([]);
  }, 30_000); // thousands of sync file checks; slow when the full suite loads the disk
  it("every srcset image exists (reduced-motion stills, #224)", () => {
    const broken: string[] = [];
    for (const page of pages) {
      const src = readFileSync(join(root, "docs", page), "utf8");
      for (const [, ref = ""] of src.matchAll(/srcset="([^"]*)"/g)) {
        if (!existsSync(join(root, "docs", dirname(page), ref))) broken.push(`${page} -> ${ref}`);
      }
    }
    expect(broken).toEqual([]);
  });
  it("animated outputs have a still for reduced motion (#224)", () => {
    const missing: string[] = [];
    for (const page of pages) {
      const src = readFileSync(join(root, "docs", page), "utf8");
      for (const [tag, ref = ""] of src.matchAll(/<img src="([^"]+\.gif)"[^>]*>/g)) {
        if (!src.includes(`<source srcset="${ref.replace(/\.gif$/, "-still.webp")}" media="(prefers-reduced-motion: reduce)">${tag}`)) missing.push(`${page}: ${ref}`);
      }
    }
    expect(missing).toEqual([]);
  });
  it("recipe call lists name only registered tools", () => {
    const unknown: string[] = [];
    for (const page of pages.filter((p) => p.startsWith("workflows/"))) {
      const src = readFileSync(join(root, "docs", page), "utf8");
      for (const [, tool = ""] of src.matchAll(/<b>([a-z_]+)<\/b>/g)) {
        if (!registered.includes(tool)) unknown.push(`${page}: ${tool}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});

describe("docs/sitemap.xml", () => {
  it("lists every page", () => {
    const sitemap = readFileSync(join(root, "docs", "sitemap.xml"), "utf8");
    const listed = [...sitemap.matchAll(/<loc>https:\/\/tmhsdigital\.github\.io\/screencast-mcp\/([^<]*)<\/loc>/g)].map((m) => m[1]);
    const expected = pages.map((p) => p.replace(/(^|\/)index\.html$/, "$1"));
    expect(listed.sort()).toEqual(expected.sort());
  });
});

describe("README", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  it("states the real tool count", () => {
    const counts = [...readme.matchAll(/\b(\d+)(?:<!--\/tool-count-->)? (?:typed )?tools\b/g)].map((m) => Number(m[1]));
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((n) => n === registered.length), `README says ${counts.join(", ")}; manifest has ${registered.length}`).toBe(true);
  });
});

// Checked-in agent instructions must describe this repo, not a phantom
// architecture or one maintainer's local tooling (#193).
describe("agent docs", () => {
  const files = ["AGENTS.md", "CLAUDE.md", ".cursorrules", "CONTRIBUTING.md"];
  it.each(files)("%s references no nonexistent src/ path and no maintainer-only tools", (file) => {
    const text = readFileSync(join(root, file), "utf8");
    expect(text).not.toMatch(/src\/providers|ProviderManager|ctx_execute|context-mode/);
    for (const [, path = ""] of text.matchAll(/`(src\/[\w./-]+?)\/?`/g)) {
      if (path.includes("<")) continue;
      expect(existsSync(join(root, path)), `${file} mentions ${path}`).toBe(true);
    }
  });

  it("no guide says a tool is wired in src/server.ts; tools go in src/tools/index.ts and a toolset (#642)", () => {
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      expect(text, file).not.toMatch(/wired in `?src\/server\.ts/);
    }
    expect(readFileSync(join(root, ".cursorrules"), "utf8")).toMatch(/src\/tools\/index\.ts[\s\S]*TOOLSETS/);
  });

  it("CHANGELOG.md keeps a ## Unreleased heading above the newest release (#642)", () => {
    const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const first = text.match(/^## .*$/m)?.[0];
    expect(first?.trim()).toBe("## Unreleased");
  });
});

describe("ROADMAP.md (#639)", () => {
  const roadmap = readFileSync(join(root, "ROADMAP.md"), "utf8").replace(/\r\n/g, "\n");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
  const releases = changelog.split(/\n## \[/).slice(1);
  const added = releases.map((r) => ({ version: r.split("]")[0]!, added: /### Added\n([\s\S]*?)(\n### |$)/.exec(r)?.[1] ?? "" }));

  it("lists no shipped issue under Now or Next", () => {
    const upcoming = /## Now\n([\s\S]*?)\n## Not planned/.exec(roadmap)?.[1] ?? "";
    const shipped = new Set(added.flatMap((r) => [...r.added.matchAll(/#(\d+)/g)].map((m) => m[1])));
    // Issues whose first part shipped and which stay open for the rest.
    const partlyShipped = new Set(["201"]);
    for (const [, n] of upcoming.matchAll(/#(\d+)/g)) {
      if (!partlyShipped.has(n!)) expect(shipped.has(n), `#${n} shipped but is still upcoming`).toBe(false);
    }
  });

  it("has a Shipped entry for the newest release that added features", () => {
    const newest = added.find((r) => r.added.trim() !== "");
    expect(newest).toBeDefined();
    expect(roadmap).toContain(newest!.version);
  });
});
