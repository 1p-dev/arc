import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  test: {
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
    poolOptions: {
      forks: { singleFork: true },
    },
    // Alias for the openclaw plugin-sdk sub-packages so unit tests can
    // import plugin code that uses `openclaw/plugin-sdk` and
    // `openclaw/plugin-sdk/conversation-runtime` without a published
    // npm dep. The actual JS lives in ../openclaw/dist/plugin-sdk/.
    // Tests that want to stub these out further (e.g. the v4
    // targetResolver tests) overlay this with vi.mock("openclaw/...").
    alias: [
      {
        find: /^openclaw\/plugin-sdk\/conversation-runtime$/,
        replacement: resolve(__dirname, "../openclaw/dist/plugin-sdk/conversation-runtime.js"),
      },
      {
        find: /^openclaw\/plugin-sdk$/,
        replacement: resolve(__dirname, "../openclaw/dist/plugin-sdk/index.js"),
      },
    ],
  },
});
