import { LEGACY_PACKAGE_MANIFEST_KEYS } from "../canon/legacy-names.js";

export const MANIFEST_KEY = "player-one" as const;

/**
 * Our block of a parsed `package.json` (a plugin, a hook pack or a catalogue
 * entry): under `player-one`, else under an older package's key
 * (`LEGACY_PACKAGE_MANIFEST_KEYS`, operator ruling 45). Every
 * reader of the block goes through here; nothing writes the old keys.
 */
export function readPackageManifestBlock<T>(pkg: unknown): T | undefined {
  if (!pkg || typeof pkg !== "object") {
    return undefined;
  }
  for (const key of [MANIFEST_KEY, ...LEGACY_PACKAGE_MANIFEST_KEYS]) {
    const block = (pkg as Record<string, unknown>)[key];
    if (block !== undefined) {
      return block as T;
    }
  }
  return undefined;
}
