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

type VitestWorkerState = { filepath?: string };

const warned = new Set<string>();

function violations(): string[] {
  const store = globalThis as Record<symbol, string[] | undefined>;
  return (store[SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY] ??= []);
}

function currentTestFile(): string | undefined {
  const state = (globalThis as { __vitest_worker__?: VitestWorkerState }).__vitest_worker__;
  return typeof state?.filepath === "string" ? state.filepath : undefined;
}

/**
 * True for an entry in this checkout's own `extensions/` tree. A test's fixture
 * plugin in a temp dir also loads as bundled through jiti, but its graph is a
 * file or two, so it is left alone.
 */
function isInSourceExtensionsTree(source: string): boolean {
  const extensionsDir = fileURLToPath(new URL("../../extensions/", import.meta.url));
  return path.resolve(source).startsWith(extensionsDir);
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
