import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Under vitest the bundled plugins dir is the source checkout (bundled-dir.ts),
 * so the loader hands a bundled extension's `index.ts` to jiti, which transpiles
 * and resolves the runtime's source graph behind it synchronously: 40 to 120 s
 * of one core on a runner, before the test's own work starts. That sat just
 * under the 120 s test timeout for weeks and tipped over whenever a runner was
 * short of CPU (30 Nov 2026: four tests red on runner-host at a commit that had
 * passed its gate). A test that needs a bundled plugin imports it through
 * vitest instead (test/helpers/bundled-provider-plugins.ts), which costs an
 * ordinary import.
 *
 * This is the guard, called by the loader just before such a load. It has three
 * modes, chosen by PLAYER_ONE_TEST_SOURCE_PLUGIN_LOAD:
 *
 * - unset (the default for now): warn. One stderr line per test file and
 *   plugin, and the load goes ahead. Many test files still do it; a survey of
 *   the whole suite will list them before the default becomes refuse.
 * - `refuse`: the load throws before jiti starts, and the refusal is recorded
 *   so a caller that swallows the throw still fails the test (test/setup.ts
 *   reads SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY after each test).
 * - `survey:<file>`: each load is written to `<file>` (one
 *   `<test file>\t<plugin id>` line) and refused without failing the test, so
 *   a survey of the suite does not pay the transpile.
 *
 * Production never sets VITEST, so nothing here runs there.
 */
export const SOURCE_PLUGIN_LOAD_MODE_ENV = "PLAYER_ONE_TEST_SOURCE_PLUGIN_LOAD";

/**
 * Refusals not yet reported. A process-global, not module state: a test that
 * resets its modules gets a second instance of this module, and test/setup.ts
 * reads the key without importing any runtime module.
 */
export const SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY = Symbol.for("player-one.test.sourcePluginLoadViolations");

const VITEST_BUNDLED_MODULES_KEY = Symbol.for("player-one.test.vitestBundledPluginModules");

type VitestWorkerState = { filepath?: string };

const warned = new Set<string>();

function violations(): string[] {
  const store = globalThis as Record<symbol, string[] | undefined>;
  return (store[SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY] ??= []);
}

function isVitestWorkerRuntime(runtimeGlobal: unknown = globalThis): boolean {
  const worker = (runtimeGlobal as { __vitest_worker__?: unknown } | null | undefined)?.__vitest_worker__;
  return typeof worker === "object" && worker !== null;
}

function currentTestFile(): string | undefined {
  const state = (globalThis as { __vitest_worker__?: VitestWorkerState }).__vitest_worker__;
  return typeof state?.filepath === "string" ? state.filepath : undefined;
}

function resolveSourceExtensionsRoot(): string {
  const raw = fileURLToPath(new URL("../../extensions/", import.meta.url));
  try {
    return fs.realpathSync(raw);
  } catch {
    return path.resolve(raw);
  }
}

/**
 * True for an entry in this checkout's own `extensions/` tree. A test's fixture
 * plugin in a temp dir also loads as bundled through jiti, but its graph is a
 * file or two, so it is left alone.
 */
function isInSourceExtensionsTree(source: string): boolean {
  const extensionsDir = resolveSourceExtensionsRoot();
  const resolved = path.resolve(source);
  const rel = path.relative(extensionsDir, resolved);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function canonicalBundledSourcePath(source: string): string | undefined {
  if (!isInSourceExtensionsTree(source)) {
    return undefined;
  }
  try {
    const real = fs.realpathSync(path.resolve(source));
    return isInSourceExtensionsTree(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Register pre-imported bundled extension modules for a Vitest test that
 * exercises the real plugin loader (`loadPlayerOnePlugins`) without paying
 * synchronous jiti TypeScript transpilation.
 *
 * Strictly gated on the Vitest worker runtime (`globalThis.__vitest_worker__`,
 * never an environment variable) and strictly restricted to canonical files
 * inside this checkout's `runtime/extensions/` source tree. Production runs and
 * operator extensions can never activate this path.
 */
export function registerVitestBundledPluginModules(
  entries: ReadonlyArray<{ source: string; module: unknown }>,
  runtimeGlobal: unknown = globalThis,
): void {
  if (!isVitestWorkerRuntime(runtimeGlobal)) {
    return;
  }
  const store = runtimeGlobal as Record<symbol, Map<string, unknown> | undefined>;
  const map = (store[VITEST_BUNDLED_MODULES_KEY] ??= new Map());
  for (const entry of entries) {
    const canonical = canonicalBundledSourcePath(entry.source);
    if (canonical) {
      map.set(canonical, entry.module);
    }
  }
}

/** Clear any Vitest bundled-plugin module stand-ins registered in this worker. */
export function clearVitestBundledPluginModules(runtimeGlobal: unknown = globalThis): void {
  const store = runtimeGlobal as Record<symbol, Map<string, unknown> | undefined>;
  store[VITEST_BUNDLED_MODULES_KEY]?.clear();
}

/**
 * Resolve a Vitest-imported bundled extension module for `source`.
 * Always returns `undefined` outside a real Vitest worker runtime (regardless
 * of `process.env.VITEST`) or for any path outside `runtime/extensions/`.
 */
export function resolveVitestBundledPluginModule(source: string, runtimeGlobal: unknown = globalThis): unknown {
  if (!isVitestWorkerRuntime(runtimeGlobal)) {
    return undefined;
  }
  const store = runtimeGlobal as Record<symbol, Map<string, unknown> | undefined>;
  const map = store[VITEST_BUNDLED_MODULES_KEY];
  if (!map || map.size === 0) {
    return undefined;
  }
  const canonical = canonicalBundledSourcePath(source);
  return canonical ? map.get(canonical) : undefined;
}

/** Repo-relative path of a test file (`runtime/src/...`, `platform-tests/unit/...`), with `/` separators. */
function repoRelative(file: string): string {
  const normalized = file.split(path.sep).join("/");
  const match = /\/((?:runtime|platform-tests|ui)\/.*)$/.exec(normalized);
  return match ? match[1] : normalized;
}

/** Called by the plugin loader just before it hands a bundled extension to jiti (see the modes above). */
export function checkVitestSourcePluginLoad(
  params: { pluginId: string; source: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.VITEST || !isInSourceExtensionsTree(params.source)) {
    return;
  }
  const testFile = repoRelative(currentTestFile() ?? "<unknown test file>");
  const mode = env[SOURCE_PLUGIN_LOAD_MODE_ENV]?.trim() ?? "";
  if (mode.startsWith("survey:")) {
    fs.appendFileSync(mode.slice("survey:".length), `${testFile}\t${params.pluginId}\n`);
    throw new Error(`source plugin load of "${params.pluginId}" refused by the ${SOURCE_PLUGIN_LOAD_MODE_ENV} survey`);
  }
  const message =
    `${testFile} loaded the bundled plugin "${params.pluginId}" from source through jiti ` +
    `(${repoRelative(params.source)}). That transpiles the runtime's source graph on one core, ` +
    `40-120 s cold, and times the test out on a busy runner. Give the test its plugins through ` +
    `vitest instead (test/helpers/bundled-provider-plugins.ts), or mock the provider runtime.`;
  if (mode === "refuse") {
    violations().push(message);
    throw new Error(message);
  }
  const key = `${testFile}\t${params.pluginId}`;
  if (!warned.has(key)) {
    warned.add(key);
    process.stderr.write(`[source-plugin-load] warning: ${message}\n`);
  }
}

/** The refusals since the last call, cleared. */
export function takeSourcePluginLoadViolations(): string[] {
  const list = violations();
  return list.splice(0, list.length);
}
