import { configDefaults, defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { PLATFORM_ADDON_DEPENDENT_TESTS, addonDependentTestExcludes } from "../runtime/test/helpers/optional-addons.ts";

export default defineConfig({
  test: {
    // Never collect out of a sibling worktree. `.local/worktrees/*` are live
    // checkouts of OTHER branches -- 567 test files at the time of writing --
    // and vitest's default excludes do not cover them. Run this config from the
    // repo root and one filter collects the same file from every worktree, so a
    // run reports another branch's results as yours with nothing in the output
    // saying so. Today the cwd-relative `setupFiles` below happens to abort such
    // a run first; that is an accident, not a guard, and fixing it would unmask
    // this silently.
    exclude: [
      ...configDefaults.exclude,
      "**/.local/worktrees/**",
      // Tests that need an optional bundled add-on are left out while its folder is absent (the public tree).
      ...addonDependentTestExcludes(PLATFORM_ADDON_DEPENDENT_TESTS),
    ],
    // Load .env.test for connection config
    env: {},
    setupFiles: ["./setup.ts"],
    // Generous timeouts -- we're talking to a real runtime. 120 s rather than
    // 60: on a busy NAS battery runner a case that drives the CI scripts took
    // past 60 s (run 41185604433), and the operator asked for more room
    // (2026-11-01). A test that really hangs still fails, a minute later.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Sequential -- tests share a single SQLite database via the runtime.
    // Parallel execution causes "database is locked" errors and connection
    // exhaustion (WebSocket hookTimeout failures).
    pool: "forks",
    // Sequential, but NOT pinned into one long-lived fork. singleFork ran all
    // 423 files in a single child, whose RSS climbed monotonically (306MB ->
    // 3.3GB measured, GC sawtooth on a rising floor) until the child died and
    // the parent reported ERR_IPC_CHANNEL_CLOSED -- taking every file it had
    // not reached with it (#596). fileParallelism keeps the one-file-at-a-time
    // ordering the shared SQLite runtime needs, while letting the pool recycle
    // the worker so memory is released between files.
    fileParallelism: false,
    // Alias the runtime's plugin SDK so unit tests can import plugin code
    // without a published npm dependency (the package is named `player-one`;
    // the directory is runtime). Tests that want to stub these out further
    // (e.g. the v4 targetResolver tests) overlay this with
    // vi.mock("player-one/...").
    //
    // ONLY THE EXCEPTIONS ARE LISTED. The last-resort catch-all at the bottom
    // maps every subpath to its runtime SOURCE, so an entry is worth writing
    // only when the answer is something else -- the entries below all point at
    // dist. Fifty entries that merely restated the catch-all were deleted on
    // 2026-08-29: each was a line two lanes had to insert into on the same
    // afternoon, and none of them changed a single resolution.
    // `runtime/test/plugin-sdk-registration-points.test.ts` fails if one comes
    // back.
    alias: [
      {
        find: /^player-one\/plugin-sdk\/conversation-runtime$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/conversation-runtime.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/agent-runtime$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/agent-runtime.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/curated-models$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/curated-models.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/resource-monitor$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/resource-monitor.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/provider-auth$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/provider-auth.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/provider-models$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/provider-models.js"),
      },
      {
        find: /^player-one\/plugin-sdk\/plugin-entry$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/plugin-entry.js"),
      },
      {
        find: /^player-one\/plugin-sdk$/,
        replacement: resolve(__dirname, "../runtime/dist/plugin-sdk/index.js"),
      },
      {
        // LAST RESORT, and it must stay last: every explicit entry above wins, including
        // the ones that deliberately point at dist. This catches the subpaths a suite
        // never imports but its GRAPH reaches -- a runtime module pulls the plugin
        // runtime, that pulls a channel extension, and the extension imports a dozen
        // subpaths nobody listed here. Before this, such a suite died at collection naming
        // a file it had never heard of (skills-load-notes-limit, on
        // extensions/signal/src/accounts.ts). Resolution only: it does NOT make the
        // core-to-extension edge legal, and the graph guard's "present" rows carry that
        // truth.
        find: /^player-one\/plugin-sdk\/(.+)$/,
        replacement: resolve(__dirname, "../runtime/src/plugin-sdk/$1.ts"),
      },
      // `ws` is a transitive dep of plugin/src (subagentRuntimeFallback) that
      // platform-tests/ does not itself depend on; point it at the runtime's copy so a
      // unit test can import plugin modules whose graph reaches it without a
      // socket ever being opened.
      { find: /^ws$/, replacement: resolve(__dirname, "../runtime/node_modules/ws/index.js") },
      // Vendored flowdown-runtime bare specifiers, so a backbone artifact (e.g. the
      // conductor) can be unit-tested with a mock rt without a vendored node_modules.
      {
        find: /^flowdown-runtime\/stepper$/,
        replacement: resolve(__dirname, "../runtime/assets/flowdown/runtime/js/lib/stepper.mjs"),
      },
      {
        find: /^flowdown-runtime\/state$/,
        replacement: resolve(__dirname, "../runtime/assets/flowdown/runtime/js/lib/state.mjs"),
      },
      {
        find: /^flowdown-runtime\/helpers$/,
        replacement: resolve(__dirname, "../runtime/assets/flowdown/runtime/js/helpers.mjs"),
      },
      {
        find: /^flowdown-runtime$/,
        replacement: resolve(__dirname, "../runtime/assets/flowdown/runtime/js/flowdown-runtime.mjs"),
      },
    ],
  },
});
