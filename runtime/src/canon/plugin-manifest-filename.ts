/**
 * Canon fact: what an extension's plugin manifest is called.
 *
 * One owner for the filename PAIR. `1p.plugin.json` is the Player One spelling and
 * the preferred one; `1p.plugin.json` is the spelling the extensions
 * inherited from the upstream fork. Both are accepted everywhere a manifest is
 * read, and the Player One name wins when a directory somehow carries both.
 *
 * WHICH EXTENSIONS CARRY WHICH NAME (operator ruling, 2026-09-03).
 *
 * Player One-authored extensions carry `1p.plugin.json`; extensions inherited from
 * the fork keep `openclaw.plugin.json`. "Ours" is decided by the git history of
 * the manifest -- created in this repository rather than arriving with the
 * vendor commit -- not by what the directory is called. Today that is
 * `player-one-models` (created 2026-05-29 in `plugin/extensions/`) and `email`
 * (created 2026-04-13 as the `plugin-email-channel` scaffold); the other 78
 * manifests arrived with the fork import of 2026-06-11 and are not ours to
 * rename. The inventory is pinned in
 * `plugins/manifest-filename-pair.test.ts`.
 *
 * WHY BOTH NAMES STAY ACCEPTED. The inherited manifests are upstream's files,
 * and a third-party plugin installed from npm or a tarball ships whichever name
 * its author wrote. Neither is a migration that finishes: this pair is
 * permanent, unlike the config-file pair next door, where the old spelling
 * survives on disk through a symlink.
 *
 * Same shape as `config-path.ts`, which owns the `1p.json` /
 * `1p.json` pair: the resolver creates nothing, follows nothing, and
 * answers with a path rather than a promise that the file is loadable.
 */

import fs from "node:fs";
import path from "node:path";

/** The Player One spelling. Preferred, and the name a fresh manifest is written under. */
export const PLAYER_ONE_PLUGIN_MANIFEST_FILENAME = "1p.plugin.json";

/** The spelling inherited from the upstream fork. Accepted, never rewritten. */
export const INHERITED_PLUGIN_MANIFEST_FILENAME = "1p.plugin.json";

/**
 * Both spellings in preference order. Every reader that enumerates candidate
 * manifest names reads this array, so membership and order have one owner.
 */
export const PLUGIN_MANIFEST_FILENAMES = [PLAYER_ONE_PLUGIN_MANIFEST_FILENAME, INHERITED_PLUGIN_MANIFEST_FILENAME] as const;

export type PluginManifestFilename = (typeof PLUGIN_MANIFEST_FILENAMES)[number];

/** True when `name` is one of the two manifest filenames, either spelling. */
export function isPluginManifestFilename(name: string): name is PluginManifestFilename {
  return (PLUGIN_MANIFEST_FILENAMES as readonly string[]).includes(name);
}

function existsQuietly(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

/**
 * The manifest filename to use inside `dir`: the Player One name whenever it is
 * present there, else the inherited name whenever THAT is present, else the
 * Player One name as the fresh default. Creates nothing.
 *
 * A directory carrying both is an authoring mistake rather than the hostile
 * split shape `config-path.ts` guards against -- an extension directory holds
 * no tenant data, and reading the wrong one costs a diagnostic, not a lost
 * tree -- so the Player One name simply wins and no notice is emitted.
 */
export function resolvePluginManifestFilenameIn(dir: string): PluginManifestFilename {
  for (const filename of PLUGIN_MANIFEST_FILENAMES) {
    if (existsQuietly(path.join(dir, filename))) {
      return filename;
    }
  }
  return PLAYER_ONE_PLUGIN_MANIFEST_FILENAME;
}

/**
 * Absolute path of `dir`'s manifest under the preferred spelling present there,
 * falling back to the Player One name when the directory carries neither. Callers
 * report that fallback path in their "manifest not found" diagnostic, which is
 * why the fallback is the name a new plugin should be written under.
 */
export function resolvePluginManifestPathIn(dir: string): string {
  return path.join(dir, resolvePluginManifestFilenameIn(dir));
}

/** True when `dir` carries a plugin manifest under either spelling. */
export function hasPluginManifestIn(dir: string): boolean {
  return PLUGIN_MANIFEST_FILENAMES.some((filename) => existsQuietly(path.join(dir, filename)));
}
