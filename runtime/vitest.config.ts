import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { pluginSdkSubpaths } from "./scripts/lib/plugin-sdk-entries.mjs";
import {
  behaviorManifestPath,
  unitMemoryHotspotManifestPath,
  unitTimingManifestPath,
} from "./scripts/test-runner-manifest.mjs";
import { PLAYER_ONE_PACKAGE_NAME } from "./src/canon/package-name.ts";
import { ADDON_DEPENDENT_TESTS, addonDependentTestExcludes } from "./test/helpers/optional-addons.ts";
import { scaleTestTimeout } from "./test/helpers/timeout-scale.ts";
import { loadVitestExperimentalConfig, resolveVitestCompileCacheDir } from "./vitest.performance-config.ts";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));
const isCI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const isWindows = process.platform === "win32";
// A worker per CPU this process may use, at least four. `os.availableParallelism()`
// honours a container's CPU quota (cgroup cpu.max) and `os.cpus()` does not: on
// the runners it counted the host's 8 or 6 CPUs for a container allowed 6 or
// 3.5, and every extra fork is memory the container does not have to spare.
const localWorkers = Math.max(4, Math.min(16, os.availableParallelism()));

// Node's V8 compile cache for the externalised npm packages every fork loads.
// It is read at process start, so this assignment -- in the config module, the
// earliest code this package runs inside vitest -- is what reaches the pool
// workers, which vitest spawns with `{ ...process.env }`. See
// resolveVitestCompileCacheDir for the measurement and the opt-out.
const compileCacheDir = resolveVitestCompileCacheDir(process.env, repoRoot);
if (compileCacheDir) {
  process.env.NODE_COMPILE_CACHE = compileCacheDir;
}
const ciWorkers = isWindows ? 2 : 3;
export default defineConfig({
  resolve: {
    // The SDK under the package name. Keep the set ordered: the base
    // `<name>/plugin-sdk` alias is a prefix match.
    alias: [
      {
        find: `${PLAYER_ONE_PACKAGE_NAME}/extension-api`,
        replacement: path.join(repoRoot, "src", "extensionAPI.ts"),
      },
      ...pluginSdkSubpaths.map((subpath) => ({
        find: `${PLAYER_ONE_PACKAGE_NAME}/plugin-sdk/${subpath}`,
        replacement: path.join(repoRoot, "src", "plugin-sdk", `${subpath}.ts`),
      })),
      {
        find: `${PLAYER_ONE_PACKAGE_NAME}/plugin-sdk`,
        replacement: path.join(repoRoot, "src", "plugin-sdk", "index.ts"),
      },
    ],
  },
  test: {
    // Scaled by PLAYER_ONE_TEST_TIMEOUT_SCALE, which is 1 (unchanged) unless the
    // environment sets it. The CI battery sets it per lane because the hosted
    // 4-vCPU runners measure 2.5x the dev box on the same sha, and a family of
    // tests was going red there for no reason but the clock (#692). Every
    // scoped config below spreads this `test` block, so one edit covers every
    // runtime lane. See test/helpers/timeout-scale.ts for the measurement.
    testTimeout: scaleTestTimeout(120_000),
    hookTimeout: scaleTestTimeout(isWindows ? 180_000 : 120_000),
    // Many suites rely on `vi.stubEnv(...)` and expect it to be scoped to the test.
    // Keep env restoration automatic so shared-worker runs do not leak state.
    unstubEnvs: true,
    // Same rationale as unstubEnvs: avoid cross-test pollution from shared globals.
    unstubGlobals: true,
    pool: "forks",
    maxWorkers: isCI ? ciWorkers : localWorkers,
    forceRerunTriggers: [
      "package.json",
      "pnpm-lock.yaml",
      "test/setup.ts",
      "scripts/test-parallel.mjs",
      "scripts/test-runner-manifest.mjs",
      "vitest.channel-paths.mjs",
      "vitest.channels.config.ts",
      "vitest.config.ts",
      "vitest.e2e.config.ts",
      "vitest.extensions.config.ts",
      "vitest.gateway.config.ts",
      "vitest.live.config.ts",
      "vitest.performance-config.ts",
      "vitest.scoped-config.ts",
      "vitest.unit.config.ts",
      "vitest.unit-paths.mjs",
      behaviorManifestPath,
      unitTimingManifestPath,
      unitMemoryHotspotManifestPath,
    ],
    include: [
      "src/**/*.test.ts",
      "extensions/**/*.test.ts",
      "test/**/*.test.ts",
      "ui/src/ui/app-chat.test.ts",
      "ui/src/ui/views/agents-utils.test.ts",
      "ui/src/ui/views/chat.test.ts",
      "ui/src/ui/views/nodes.devices.test.ts",
      "ui/src/ui/views/usage-render-details.test.ts",
      "ui/src/ui/controllers/agents.test.ts",
      "ui/src/ui/controllers/chat.test.ts",
      "ui/src/ui/controllers/sessions.test.ts",
      "ui/src/ui/views/sessions.test.ts",
      "ui/src/ui/app-gateway.sessions.node.test.ts",
    ],
    setupFiles: ["test/setup.ts"],
    exclude: [
      "dist/**",
      "apps/macos/**",
      "apps/macos/.build/**",
      "**/node_modules/**",
      "**/vendor/**",
      "dist/PlayerOne.app/**",
      "**/*.live.test.ts",
      "**/*.e2e.test.ts",
      // Tests that need an optional bundled add-on are left out while its folder is absent (the public tree).
      ...addonDependentTestExcludes(ADDON_DEPENDENT_TESTS),
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      // No `all` option: Vitest 4 removed it. With `include` set below, every
      // matching file is counted, exercised or not.
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 55,
        statements: 70,
      },
      // Anchor to repo-root `src/` only. Without this, coverage globs can
      // unintentionally match nested `*/src/**` folders (extensions, apps, etc).
      include: ["./src/**/*.ts"],
      exclude: [
        // Never count workspace packages/apps toward core coverage thresholds.
        "extensions/**",
        "apps/**",
        "ui/**",
        "test/**",
        "src/**/*.test.ts",
        // Entrypoints and wiring (covered by CI smoke + manual/e2e flows).
        "src/entry.ts",
        "src/index.ts",
        "src/runtime.ts",
        "src/channel-web.ts",
        "src/logging.ts",
        "src/cli/**",
        "src/commands/**",
        "src/daemon/**",
        "src/hooks/**",
        "src/macos/**",

        // Large integration surfaces; validated via e2e/manual/contract tests.
        "src/acp/**",
        "src/agents/**",
        "src/channels/**",
        "src/gateway/**",
        "src/line/**",
        "src/media-understanding/**",
        "src/node-host/**",
        "src/plugins/**",
        "src/providers/**",

        // Some agent integrations are intentionally validated via manual/e2e runs.
        "src/agents/model-scan.ts",
        "src/agents/pi-embedded-runner.ts",
        "src/agents/sandbox-paths.ts",
        "src/agents/sandbox.ts",
        "src/agents/skills-install.ts",
        "src/agents/pi-tool-definition-adapter.ts",
        "src/agents/tools/discord-actions*.ts",
        "src/agents/tools/slack-actions.ts",

        // Hard-to-unit-test modules; exercised indirectly by integration tests.
        "src/infra/state-migrations.ts",
        "src/infra/skills-remote.ts",
        "src/infra/update-check.ts",
        "src/infra/ports-inspect.ts",
        "src/infra/outbound/outbound-session.ts",

        // Runtime server integration surfaces are intentionally validated via manual/e2e runs.
        "src/gateway/control-ui.ts",
        "src/gateway/server-bridge.ts",
        "src/gateway/server-channels.ts",
        "src/gateway/server-methods/config.ts",
        "src/gateway/server-methods/send.ts",
        "src/gateway/server-methods/skills.ts",
        "src/gateway/server-methods/talk.ts",
        "src/gateway/server-methods/web.ts",
        "src/gateway/server-methods/wizard.ts",

        // Process bridges are hard to unit-test in isolation.
        "src/gateway/call.ts",
        "src/process/tau-rpc.ts",
        "src/process/exec.ts",
        // Interactive UIs/flows are intentionally validated via manual/e2e runs.
        "src/tui/**",
        "src/wizard/**",
        // Channel surfaces are largely integration-tested (or manually validated).
        "src/browser/**",
        "src/channels/web/**",
        "src/webchat/**",
        "src/gateway/server.ts",
        "src/gateway/client.ts",
        "src/gateway/protocol/**",
        "src/infra/tailscale.ts",
      ],
    },
    ...loadVitestExperimentalConfig(process.env, repoRoot),
  },
});
