import os from "node:os";
import { defineConfig } from "vitest/config";
import baseConfig from "./vitest.config.ts";

const base = baseConfig as unknown as Record<string, unknown>;
const isCI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
// The CPUs this process may use, which is what vitest sizes its own pools from.
// In a mai battery container `os.cpus()` counts the host's 8 threads while the
// cgroup allows 2, so it gave 2 workers there against 1 on a hosted runner, and
// a mesh file's instances booted beside another file's.
const cpuCount = os.availableParallelism();
// Keep e2e runs deterministic and cheap by default; callers can still override via PLAYER_ONE_E2E_WORKERS.
const defaultWorkers = isCI ? Math.min(2, Math.max(1, Math.floor(cpuCount * 0.25))) : 1;
const requestedWorkers = Number.parseInt(process.env.PLAYER_ONE_E2E_WORKERS ?? "", 10);
const e2eWorkers =
  Number.isFinite(requestedWorkers) && requestedWorkers > 0 ? Math.min(16, requestedWorkers) : defaultWorkers;
const verboseE2E = process.env.PLAYER_ONE_E2E_VERBOSE === "1";

const baseTest = (baseConfig as { test?: { exclude?: string[] } }).test ?? {};
const exclude = (baseTest.exclude ?? []).filter((p) => p !== "**/*.e2e.test.ts");

export default defineConfig({
  ...base,
  test: {
    ...baseTest,
    // Keep e2e in process forks for deterministic cross-file isolation.
    pool: "forks",
    maxWorkers: e2eWorkers,
    silent: !verboseE2E,
    include: ["test/**/*.e2e.test.ts", "src/**/*.e2e.test.ts", "extensions/**/*.e2e.test.ts"],
    exclude,
  },
});
