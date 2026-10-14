/**
 * Canon fact: what an extension's plugin manifest is called.
 *
 * `1p.plugin.json`, for every extension: the bundled ones, and a third-party
 * plugin installed from npm or a tarball. The resolver creates nothing,
 * follows nothing, and answers with a path rather than a promise that the
 * file is loadable.
 *
 * The build scripts run before any TypeScript exists and carry the one copy,
 * `scripts/lib/plugin-manifest-filenames.mjs`, pinned by source in
 * `plugin-manifest-filename.test.ts`.
 */

import fs from "node:fs";
import path from "node:path";

/** The manifest's filename. */
export const PLAYER_ONE_PLUGIN_MANIFEST_FILENAME = "1p.plugin.json";

/**
 * Absolute path of `dir`'s manifest. Callers report it in their "manifest not
 * found" diagnostic, which is why it is answered whether or not the file exists.
 */
export function resolvePluginManifestPathIn(dir: string): string {
  return path.join(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
}

/** True when `dir` carries a plugin manifest. */
export function hasPluginManifestIn(dir: string): boolean {
  try {
    return fs.existsSync(resolvePluginManifestPathIn(dir));
  } catch {
    return false;
  }
}
