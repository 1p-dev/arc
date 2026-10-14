import path from "node:path";

type EnvMap = Record<string, string | undefined>;

const isEnabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

const isDisabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
};

export function loadVitestExperimentalConfig(env: EnvMap = process.env): {
  experimental?: {
    fsModuleCache?: true;
    importDurations?: { print: true };
    printImportBreakdown?: true;
  };
} {
  const experimental: {
    fsModuleCache?: true;
    importDurations?: { print: true };
    printImportBreakdown?: true;
  } = {};

  if (!isDisabled(env.PLAYER_ONE_VITEST_FS_MODULE_CACHE)) {
    experimental.fsModuleCache = true;
  }
  if (isEnabled(env.PLAYER_ONE_VITEST_IMPORT_DURATIONS)) {
    experimental.importDurations = { print: true };
  }
  if (isEnabled(env.PLAYER_ONE_VITEST_PRINT_IMPORT_BREAKDOWN)) {
    experimental.printImportBreakdown = true;
  }

  return Object.keys(experimental).length > 0 ? { experimental } : {};
}

/**
 * Where Node keeps the V8 compile cache for a test run, or null when it is off.
 *
 * Vitest transforms first-party source itself and caches the result
 * (`experimental.fsModuleCache`), but every fork still loads the externalised
 * npm packages through Node's own loader, and with `isolate: true` it does that
 * once per test FILE. `test/setup.ts` alone reaches about 48 packages,
 * `@aws-sdk/client-bedrock`, `sharp` and every `@earendil-works/pi-ai` provider
 * among them. `NODE_COMPILE_CACHE` caches V8's compilation of exactly those.
 *
 * Measured 2026-09-03 on the 6-core / 21 GiB Linux dev box, counts identical in
 * every run:
 *
 *   src/commands  122 files / 987 tests    191.5s mean of four -> 154.3s mean of four   -19%
 *   src/gateway   291 files / 3135 tests   378s -> 353s                                  -7%
 *
 * The gateway lane gains less because its files are dominated by first-party
 * graph, which vitest was already caching.
 *
 * It has to be an environment variable set BEFORE the process starts, so the
 * config module is the last place it can be set and still work: vitest reads
 * `{ ...process.env }` when it spawns each pool worker, so an assignment here
 * reaches every fork. Opt out with PLAYER_ONE_TEST_NO_COMPILE_CACHE=1; an explicit
 * NODE_COMPILE_CACHE always wins.
 */
export function resolveVitestCompileCacheDir(env: EnvMap = process.env, repoRoot = "."): string | null {
  if (isEnabled(env.PLAYER_ONE_TEST_NO_COMPILE_CACHE)) {
    return null;
  }
  const explicit = env.NODE_COMPILE_CACHE?.trim();
  if (explicit) {
    return explicit;
  }
  return path.join(repoRoot, "node_modules", ".cache", "node-compile-cache");
}
