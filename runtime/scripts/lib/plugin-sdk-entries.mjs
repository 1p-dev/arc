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
const ENTRY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugin-sdk-entrypoints");

export function readPluginSdkEntrypointNames(dir = ENTRY_DIR) {
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .toSorted();
}

export const pluginSdkEntrypoints = readPluginSdkEntrypointNames();

export const pluginSdkSubpaths = pluginSdkEntrypoints.filter((entry) => entry !== "index");

export function buildPluginSdkEntrySources() {
  return Object.fromEntries(pluginSdkEntrypoints.map((entry) => [entry, `src/plugin-sdk/${entry}.ts`]));
}

export function buildPluginSdkSpecifiers() {
  return pluginSdkEntrypoints.map((entry) =>
    entry === "index" ? "player-one/plugin-sdk" : `player-one/plugin-sdk/${entry}`,
  );
}

export function buildPluginSdkPackageExports(entries = pluginSdkEntrypoints) {
  // Sorted, because the entry names arrive sorted from the directory. That is
  // the whole point: a lane adding `player-one-alpha` writes near the top of the block
  // and a lane adding `player-one-zulu` near the bottom, so two seams registered on
  // the same afternoon are two distant hunks rather than one shared line.
  return Object.fromEntries(
    entries
      .map((entry) => [
        entry === "index" ? "./plugin-sdk" : `./plugin-sdk/${entry}`,
        {
          types: `./dist/plugin-sdk/${entry}.d.ts`,
          default: `./dist/plugin-sdk/${entry}.js`,
        },
      ])
      // By KEY, so the block reads alphabetically and `./plugin-sdk` itself --
      // a prefix of every other key -- sorts to the front where it belongs.
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

/**
 * Replace the whole `./plugin-sdk*` block of an exports map with the derived,
 * sorted one, leaving every other key where it is and as it is.
 *
 * The block is rebuilt rather than appended to. Appending one key is what put
 * every lane's export on the same line; rebuilding puts each name at the
 * position its own spelling dictates, which no other lane shares. One
 * derivation, used by both `sync-plugin-sdk-exports.mjs` and `add-seam.mjs`, so
 * the tool a lane runs and the check CI runs cannot disagree.
 */
export function withSortedPluginSdkExports(currentExports, entries = pluginSdkEntrypoints) {
  const derived = buildPluginSdkPackageExports(entries);
  const next = {};
  let inserted = false;
  const insert = () => {
    if (inserted) {
      return;
    }
    Object.assign(next, derived);
    inserted = true;
  };
  for (const [key, value] of Object.entries(currentExports)) {
    if (key.startsWith("./plugin-sdk")) {
      insert();
      continue;
    }
    next[key] = value;
    if (key === ".") {
      insert();
    }
  }
  insert();
  return next;
}

export function listPluginSdkDistArtifacts() {
  return pluginSdkEntrypoints.flatMap((entry) => [`dist/plugin-sdk/${entry}.js`, `dist/plugin-sdk/${entry}.d.ts`]);
}
