import mikecannLint from "mikecann-lint";
import oracles from "@tanstack/eslint-plugin-oracles";

// This repo's TypeScript, for the rules below the pack's.
const TS = ["{runner,relay,convex,web}/**/*.{ts,tsx,mts,cts}"];

export default [
  // Lints the TypeScript in convex/, web/, relay/, runner/ and features/
  // (the GPUI specs' steps, typed by features/tsconfig.json). The rest is
  // Swift, Rust and the public site, each with checks of its own, and the
  // mock runner (plain JavaScript, never linted; check.sh parses it).
  // runner/ and features/ aren't React: their use... functions aren't hooks.
  ...(await mikecannLint({
    root: import.meta.dirname,
    ignores: [
      "mock-runner/**",
      "desktop/**",
      "android-native/**",
      "ios/**",
      "site/**",
      "docs/**",
      "scripts/**",
      "runner/box/spike/**",
      // Gone since 2 Dec 2026, but a checkout that once built them keeps an
      // ignored app/.build or dock/.build that lint would otherwise read.
      "app/**",
      "dock/**",
    ],
    untyped: ["runner/scripts/**"],
    notReact: ["runner/**", "relay/**", "features/**"],
  })),
  {
    // No any: use unknown and narrow it. (Floating and misused promises,
    // exhaustive switches and unused names come from mikecann-lint 0.2.)
    files: TS,
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // Fields named like a lifecycle that aren't one this server moves:
    // projects.state is free text a project's threads write about where it
    // stands; threadIndex.status and threadIndex.waitState mirror what the
    // runner reports for a thread (its own lifecycle, in runner/), so another
    // Mac can sort it the same way.
    files: ["convex/**"],
    rules: {
      "mikecann-lint/status-on-state-machine": ["error", { ignore: ["projects.state", "threadIndex.status", "threadIndex.waitState"] }],
    },
  },
  {
    // Disables for rules this setup doesn't turn on, kept for editors that do.
    files: [
      "runner/src/adapters/acp/mcp-http.ts",
      "runner/src/adapters/codex/tools.ts",
      "runner/src/patch-trust.ts",
      "runner/test/unit/context-budget.test.ts",
      "web/src/link-policy.ts",
    ],
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },
  oracles.configs.recommended,
  oracles.configs.production,
  {
    files: ["runner/src/**/*.{ts,tsx,js,jsx,mjs}"],
    plugins: { oracle: oracles },
    rules: {
      "oracle/no-oracle-disable": "error",
      "oracle/probe-form": "error",
    },
  },
];
