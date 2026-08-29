import { configDefaults, defineConfig } from "vitest/config";
import { resolve } from "node:path";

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
      // Quarantined 2026-08-19: the smoke and e2e layers were retired as
      // old and broken (operator call). Kept in-tree rather than deleted so
      // the passing cases can be salvaged, but excluded so a bare
      // `vitest run` does not collect them.
      "**/legacy/**",
    ],
    // Load .env.test for connection config
    env: {},
    setupFiles: ["./setup.ts"],
    // Generous timeouts -- we're talking to a real gateway
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Sequential -- tests share a single SQLite database via the gateway.
    // Parallel execution causes "database is locked" errors and connection
    // exhaustion (WebSocket hookTimeout failures).
    pool: "forks",
    // Sequential, but NOT pinned into one long-lived fork. singleFork ran all
    // 423 files in a single child, whose RSS climbed monotonically (306MB ->
    // 3.3GB measured, GC sawtooth on a rising floor) until the child died and
    // the parent reported ERR_IPC_CHANNEL_CLOSED -- taking every file it had
    // not reached with it (#596). fileParallelism keeps the one-file-at-a-time
    // ordering the shared SQLite gateway needs, while letting the pool recycle
    // the worker so memory is released between files.
    fileParallelism: false,
    // Alias the gateway's plugin SDK so unit tests can import plugin code
    // without a published npm dependency (the package is named `easy`; the
    // directory is easyclaw). Every pattern accepts both package names --
    // `easy`, and `openclaw` for one release after the rename (R1 step 4) --
    // and maps them to ONE file, so the two spellings are one module here as
    // they are in the image. Tests that want to stub these out further (e.g.
    // the v4 targetResolver tests) overlay this with vi.mock("easy/...").
    //
    // ONLY THE EXCEPTIONS ARE LISTED. The last-resort catch-all at the bottom
    // maps every subpath to its gateway SOURCE, so an entry is worth writing
    // only when the answer is something else -- the entries below all point at
    // dist. Fifty entries that merely restated the catch-all were deleted on
    // 2026-08-29: each was a line two lanes had to insert into on the same
    // afternoon, and none of them changed a single resolution.
    // `easyclaw/test/plugin-sdk-registration-points.test.ts` fails if one comes
    // back.
    alias: [
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/conversation-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/conversation-runtime.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/agent-runtime$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/agent-runtime.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/curated-models$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/curated-models.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/resource-monitor$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/resource-monitor.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-auth$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/provider-auth.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/provider-models$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/provider-models.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk\/plugin-entry$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/plugin-entry.js"),
      },
      {
        find: /^(?:easy|openclaw)\/plugin-sdk$/,
        replacement: resolve(__dirname, "../easyclaw/dist/plugin-sdk/index.js"),
      },
      {
        // LAST RESORT, and it must stay last: every explicit entry above wins, including
        // the ones that deliberately point at dist. This catches the subpaths a suite
        // never imports but its GRAPH reaches -- a gateway module pulls the plugin
        // runtime, that pulls a channel extension, and the extension imports a dozen
        // subpaths nobody listed here. Before this, such a suite died at collection naming
        // a file it had never heard of (skills-load-notes-limit, on
        // extensions/signal/src/accounts.ts). Resolution only: it does NOT make the
        // core-to-extension edge legal, and the graph guard's "present" rows carry that
        // truth.
        find: /^(?:easy|openclaw)\/plugin-sdk\/(.+)$/,
        replacement: resolve(__dirname, "../easyclaw/src/plugin-sdk/$1.ts"),
      },
      // `ws` is a transitive dep of plugin/src (subagentRuntimeFallback) that
      // tests/ does not itself depend on; point it at the gateway's copy so a
      // unit test can import plugin modules whose graph reaches it without a
      // socket ever being opened.
      { find: /^ws$/, replacement: resolve(__dirname, "../easyclaw/node_modules/ws/index.js") },
      // Vendored flowdown-runtime bare specifiers, so a backbone artifact (e.g. the
      // conductor) can be unit-tested with a mock rt without a vendored node_modules.
      {
        find: /^flowdown-runtime\/stepper$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/lib/stepper.mjs"),
      },
      {
        find: /^flowdown-runtime\/state$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/lib/state.mjs"),
      },
      {
        find: /^flowdown-runtime\/helpers$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/helpers.mjs"),
      },
      {
        find: /^flowdown-runtime$/,
        replacement: resolve(__dirname, "../flowdown/runtime/js/flowdown-runtime.mjs"),
      },
    ],
  },
});
