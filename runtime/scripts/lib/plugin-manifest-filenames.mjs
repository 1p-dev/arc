/**
 * The plugin manifest filename pair, for the BUILD scripts.
 *
 * These scripts run before any TypeScript exists, so they cannot import the
 * canon module that owns the fact (`runtime/src/canon/plugin-manifest-filename.ts`).
 * This is the one copy, and it is pinned by source in that module's test, so a
 * change to the pair on either side fails there rather than shipping a build
 * that stages the wrong file.
 *
 * `easy.plugin.json` is the Easy spelling and wins where both are present;
 * `openclaw.plugin.json` is the spelling the extensions inherited from the
 * upstream fork (operator ruling, 2026-09-03).
 */

import fs from "node:fs";
import path from "node:path";

export const EASY_PLUGIN_MANIFEST_FILENAME = "easy.plugin.json";
export const INHERITED_PLUGIN_MANIFEST_FILENAME = "openclaw.plugin.json";

/** Both spellings in preference order. */
export const PLUGIN_MANIFEST_FILENAMES = [
  EASY_PLUGIN_MANIFEST_FILENAME,
  INHERITED_PLUGIN_MANIFEST_FILENAME,
];

/** True when `name` is one of the two manifest filenames, either spelling. */
export function isPluginManifestFilename(name) {
  return PLUGIN_MANIFEST_FILENAMES.includes(name);
}

/**
 * The manifest filename inside `dir`: the Easy name when present, else the
 * inherited name when present, else the Easy name as the fresh default.
 */
export function resolvePluginManifestFilenameIn(dir) {
  for (const filename of PLUGIN_MANIFEST_FILENAMES) {
    try {
      if (fs.existsSync(path.join(dir, filename))) {
        return filename;
      }
    } catch {
      // Unreadable directory: fall through to the default.
    }
  }
  return EASY_PLUGIN_MANIFEST_FILENAME;
}

/** Absolute path of `dir`'s manifest under the preferred spelling present there. */
export function resolvePluginManifestPathIn(dir) {
  return path.join(dir, resolvePluginManifestFilenameIn(dir));
}
