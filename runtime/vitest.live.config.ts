import { defineConfig } from "vitest/config";
import baseConfig from "./vitest.config.ts";

const base = baseConfig as unknown as Record<string, unknown>;
const baseTest = (baseConfig as { test?: { exclude?: string[] } }).test ?? {};
const exclude = (baseTest.exclude ?? []).filter((p) => p !== "**/*.live.test.ts");

export default defineConfig({
  ...base,
  test: {
    ...baseTest,
    // Live suites need immediate provider/gateway progress output rather than
    // Vitest's buffered per-test console capture.
    disableConsoleIntercept: true,
    // The hermetic fetch guard in test/setup.ts (b7c52b01e) is inherited with
    // baseConfig, and these suites exist to reach real providers and a real
    // runtime. Opt out here, in the config, so the exemption is visible and
    // scoped to this lane rather than exported into someone's shell.
    env: { ...((baseTest as { env?: Record<string, string> }).env ?? {}), OPENCLAW_TEST_ALLOW_NETWORK: "1" },

    maxWorkers: 1,
    include: ["src/**/*.live.test.ts"],
    exclude,
  },
});
