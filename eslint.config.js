// Flat ESLint config (ESM). A pragmatic ruleset matching the existing style:
// typescript-eslint recommended everywhere, with unused-vars allowing an
// underscore-prefix opt-out, plus a small type-aware layer on src/**/*.ts
// (via the project service) for the promise rules that matter in a server
// built on child processes and promise chains (#220).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // assets/ holds fonts and the player page; its one script is linted below.
    ignores: ["dist/**", "node_modules/**", "assets/**/*", "!assets/ui/", "!assets/ui/player.js", "coverage/**", ".claude-reports/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // Type-aware rules. The project service resolves each file to its nearest
    // tsconfig.json: tsconfig.json for sources, src/__tests__/tsconfig.json for
    // the tests (which the build config excludes).
    files: ["src/**/*.ts", "evals/**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    // A tool module registers one tool; shared schemas and helpers live in
    // src/utils, so no tool imports another (#311). index.ts is the list
    // the server registers, not a tool (#500).
    files: ["src/tools/**/*.ts"],
    ignores: ["src/tools/index.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["./*"],
              message: "Tools must not import other tool modules; put shared code in src/utils (#311).",
            },
          ],
        },
      ],
    },
  },
  {
    // Plain-JS build scripts run under Node.
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly", URL: "readonly" } },
  },
  {
    // The demo maker (demo/make-demo.mjs) runs under Node 22+, which has
    // fetch, WebSocket and performance built in.
    files: ["demo/**/*.mjs"],
    languageOptions: {
      globals: { process: "readonly", console: "readonly", URL: "readonly", fetch: "readonly", WebSocket: "readonly", performance: "readonly", Buffer: "readonly", setTimeout: "readonly" },
    },
  },
  {
    // The docs site's script runs in the browser.
    files: ["docs/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: {
        window: "readonly", document: "readonly", navigator: "readonly", location: "readonly",
        history: "readonly", performance: "readonly", requestAnimationFrame: "readonly", setTimeout: "readonly", clearTimeout: "readonly",
        IntersectionObserver: "readonly", scrollY: "readonly", innerHeight: "readonly", addEventListener: "readonly",
        dispatchEvent: "readonly", Event: "readonly", URL: "readonly", URLSearchParams: "readonly", Promise: "readonly",
      },
    },
  },
  {
    // The review player's script runs in the host's sandboxed iframe (#243).
    files: ["assets/ui/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: {
        window: "readonly", document: "readonly", ResizeObserver: "readonly",
        Element: "readonly", HTMLButtonElement: "readonly",
        setTimeout: "readonly", clearTimeout: "readonly",
      },
    },
  },
);
