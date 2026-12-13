// Every test file gets its own SCREENCAST_HOME (#605), so no test reads or
// locks the developer's real ~/.screencast-mcp registry by default. A file
// that sets SCREENCAST_HOME itself still wins: it assigns after this runs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const home = mkdtempSync(join(tmpdir(), "sc-test-home-"));
process.env.SCREENCAST_HOME = home;
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
