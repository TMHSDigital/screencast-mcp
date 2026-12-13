import { defineConfig } from "vitest/config";

// Test discovery keeps vitest's defaults; every file starts with its own
// SCREENCAST_HOME (setupHome.ts, #605).
// `npm run test:coverage` turns it on (CI runs it on the Windows Node 22 leg
// and writes the summary to the job page, #261).
export default defineConfig({
  test: {
    setupFiles: ["src/__tests__/setupHome.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/__tests__/**"],
      reporter: ["text-summary", "json-summary"],
      reportsDirectory: "coverage",
      // Still write the summary when a test fails, so CI shows it either way.
      reportOnFailure: true,
      thresholds: {
        // Floors about 3 points under what is measured, taken as the lower of
        // the Windows Node 22 CI leg (its coverage-summary artifact) and a
        // local Windows run, Dec 2026 (#503). They are there to catch a drop,
        // so raise them when coverage grows; they were 4 to 30 points behind
        // before. Per-file floors cover what an aggregate hides: the
        // recording lifecycle (#302), the main user path (#484), and the
        // path-confinement and delete code, where a gap matters most.
        // src/index.ts and src/wgcRecorder.ts run as child processes and get
        // floors once their tests collect child coverage (#295, #296).
        "src/utils/**": { lines: 93, branches: 85 },
        "src/tools/**": { lines: 88, branches: 65 },
        "src/utils/recorder.ts": { lines: 94, branches: 70 },
        "src/utils/lifecycle.ts": { lines: 90 },
        "src/utils/sessions.ts": { lines: 91 },
        "src/utils/events.ts": { lines: 93 },
        "src/tools/startRecording.ts": { lines: 89 },
        "src/utils/paths.ts": { lines: 94 },
        "src/utils/roots.ts": { lines: 95 },
        "src/utils/argPaths.ts": { lines: 95 },
        "src/utils/validate.ts": { lines: 95 },
        "src/utils/expr.ts": { lines: 95 },
        "src/utils/editSpec.ts": { lines: 95 },
        "src/utils/retention.ts": { lines: 90 },
        "src/utils/fileLock.ts": { lines: 90 },
        "src/utils/pipelineRun.ts": { lines: 85 },
        "src/tools/deleteRecording.ts": { lines: 94 },
        "src/cli.ts": { lines: 78 },
        "src/setup.ts": { lines: 82 },
        // Files the folder aggregates hid, 15-25 points under them (#605).
        "src/utils/audioDevices.ts": { lines: 85, branches: 72 },
        "src/utils/export.ts": { lines: 77 },
        "src/tools/stopRecording.ts": { lines: 79, branches: 55 },
        "src/resources.ts": { lines: 83, branches: 52 },
      },
    },
  },
});
