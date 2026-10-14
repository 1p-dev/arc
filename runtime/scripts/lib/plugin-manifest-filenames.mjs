/**
 * The plugin manifest filename, for the BUILD scripts.
 *
 * These scripts run before any TypeScript exists, so they cannot import the
 * canon module that owns the fact (`runtime/src/canon/plugin-manifest-filename.ts`).
 * This is the one copy, and it is pinned by source in that module's test, so a
 * change on either side fails there rather than shipping a build that stages
 * the wrong file.
 */

import path from "node:path";

export const PLAYER_ONE_PLUGIN_MANIFEST_FILENAME = "1p.plugin.json";

/** Absolute path of `dir`'s manifest. */
export function resolvePluginManifestPathIn(dir) {
  return path.join(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
}
