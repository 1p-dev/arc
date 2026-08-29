import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The plugin-sdk entrypoint list, assembled from ONE FILE PER SUBPATH in
 * `plugin-sdk-entrypoints/`.
 *
 * It used to be a single JSON array that `add-seam` appended to. Every lane
 * appended at the same place -- the last line before the closing bracket -- so
 * two lanes registering two unrelated seams on the same afternoon produced a
 * rebase conflict in a file neither had read. That happened three times on
 * 2026-08-29. A directory has no shared insertion point: two lanes create two
 * different files and git has nothing to reconcile.
 *
 * The file NAME is the datum. The body repeats it so `add-seam --check` can
 * catch a rename that touched only one of the two, and so the file has somewhere
 * to grow per-entry metadata later.
 *
 * Read at build and test time only -- tsdown's entry map, the .d.ts writer, the
 * release artifact list, the two subpath checkers. Nothing shipped imports this,
 * which is why a directory read is safe here where a static JSON import was
 * required before.
 */
const ENTRY_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "plugin-sdk-entrypoints",
);

export function readPluginSdkEntrypointNames(dir = ENTRY_DIR) {
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
}

export const pluginSdkEntrypoints = readPluginSdkEntrypointNames();

export const pluginSdkSubpaths = pluginSdkEntrypoints.filter((entry) => entry !== "index");

export function buildPluginSdkEntrySources() {
  return Object.fromEntries(
    pluginSdkEntrypoints.map((entry) => [entry, `src/plugin-sdk/${entry}.ts`]),
  );
}

export function buildPluginSdkSpecifiers() {
  return pluginSdkEntrypoints.map((entry) =>
    entry === "index" ? "easy/plugin-sdk" : `easy/plugin-sdk/${entry}`,
  );
}

export function buildPluginSdkPackageExports() {
  return Object.fromEntries(
    pluginSdkEntrypoints.map((entry) => [
      entry === "index" ? "./plugin-sdk" : `./plugin-sdk/${entry}`,
      {
        types: `./dist/plugin-sdk/${entry}.d.ts`,
        default: `./dist/plugin-sdk/${entry}.js`,
      },
    ]),
  );
}

export function listPluginSdkDistArtifacts() {
  return pluginSdkEntrypoints.flatMap((entry) => [
    `dist/plugin-sdk/${entry}.js`,
    `dist/plugin-sdk/${entry}.d.ts`,
  ]);
}
