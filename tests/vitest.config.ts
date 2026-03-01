import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Load .env.test for connection config
    env: {},
    setupFiles: ["./setup.ts"],
    // Generous timeouts -- we're talking to a real gateway
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // Sequential by default -- tests share a gateway
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
  },
});
