import { defineConfig } from "vitest/config";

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
  },
});
