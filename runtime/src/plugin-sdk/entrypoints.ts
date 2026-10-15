import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The plugin-sdk entrypoint list, assembled from ONE FILE PER SUBPATH in
 * `scripts/lib/plugin-sdk-entrypoints/`. The file name is the datum.
 *
 * The list was a single JSON array until 2026-08-29, when three pairs of lanes
 * each conflicted on the one line every `add-seam` run appended to. A directory
 * has no shared insertion point.
 *
 * This module is imported by tests only -- nothing under `src/` imports it and
 * `entrypoints` is not itself an SDK subpath, so it is never bundled into
 * `dist/`. That is what makes a directory read safe here; a shipped module would
 * still need the static import, because `scripts/` is not in the published
 * package.
 */
const ENTRY_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "lib",
  "plugin-sdk-entrypoints",
);

export const pluginSdkEntrypoints: string[] = fs
  .readdirSync(ENTRY_DIR)
  .filter((file) => file.endsWith(".json"))
  .map((file) => file.slice(0, -".json".length))
  .toSorted();

export const pluginSdkSubpaths = pluginSdkEntrypoints.filter((entry) => entry !== "index");

/** Map every SDK entrypoint name to its source file path inside the repo. */
export function buildPluginSdkEntrySources(entries: readonly string[] = pluginSdkEntrypoints) {
  return Object.fromEntries(entries.map((entry) => [entry, `src/plugin-sdk/${entry}.ts`]));
}

/** List the public package specifiers that should resolve to plugin SDK entrypoints. */
export function buildPluginSdkSpecifiers() {
  return pluginSdkEntrypoints.map((entry) =>
    entry === "index" ? "player-one/plugin-sdk" : `player-one/plugin-sdk/${entry}`,
  );
}

/** Build the package.json exports map for all plugin SDK subpaths. */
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

/** List the dist artifacts expected for every generated plugin SDK entrypoint. */
export function listPluginSdkDistArtifacts() {
  return pluginSdkEntrypoints.flatMap((entry) => [`dist/plugin-sdk/${entry}.js`, `dist/plugin-sdk/${entry}.d.ts`]);
}
