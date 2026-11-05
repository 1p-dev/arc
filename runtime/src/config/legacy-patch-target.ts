// A write's patch lands on the key the file actually holds (engram/inbox/2026-11-05-config-write-half-renames-legacy-keys.md).
//
// `writeConfigFile` diffs against the config as this build reads it, with old
// spellings renamed (ruling 45), and applies the patch to the file as written.
// For an entry the file still holds under an old name, the patch names the new
// one, which the file does not have, so the entry came back under its new name
// with only the changed fields, and the read kept that half: on mai the fake
// provider's block lost its `baseUrl` on every boot from 2026-11-03.
//
// The defence: in the containers whose entries are renamed objects, a patch
// for a new name the file lacks goes to the old name it has, merged onto it,
// and a deletion deletes it. Nothing in the file is renamed, so the `${VAR}`
// and secret-reference restores, which match by path, see the paths they
// always have. Moving the file to the new names is a migration's job.

import {
  normalizeLegacyAuthProfileId,
  normalizeLegacyBrowserProfileName,
  normalizeLegacyPluginId,
  normalizeLegacyProviderId,
  normalizeLegacySkillId,
} from "../canon/legacy-names.js";
import { applyMergePatch } from "./merge-patch.js";

type PlainRecord = Record<string, unknown>;

const RENAMED_ENTRY_CONTAINERS: ReadonlyArray<{ path: readonly [string, string]; newName: (key: string) => string }> = [
  { path: ["models", "providers"], newName: normalizeLegacyProviderId },
  { path: ["plugins", "entries"], newName: normalizeLegacyPluginId },
  { path: ["skills", "entries"], newName: normalizeLegacySkillId },
  { path: ["browser", "profiles"], newName: normalizeLegacyBrowserProfileName },
  { path: ["auth", "profiles"], newName: normalizeLegacyAuthProfileId },
];

function isRecord(value: unknown): value is PlainRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function child(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** `patch` with each renamed entry's change aimed at the name `base` (the file as written) holds it under. */
export function aimPatchAtLegacyKeys(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) {
    return patch;
  }
  let out: PlainRecord = patch;
  for (const { path, newName } of RENAMED_ENTRY_CONTAINERS) {
    const [outer, inner] = path;
    const held = child(child(base, outer), inner);
    const changes = child(child(out, outer), inner);
    if (!isRecord(held) || !isRecord(changes)) {
      continue;
    }
    let aimed: PlainRecord | null = null;
    for (const [key, change] of Object.entries(changes)) {
      if (Object.hasOwn(held, key)) {
        continue;
      }
      const oldName = Object.keys(held).find((name) => name !== key && newName(name) === key);
      if (oldName === undefined) {
        continue;
      }
      aimed ??= { ...changes };
      delete aimed[key];
      // A writer that started from the file as written also re-sends the old
      // entry whole; the change goes on top of it.
      aimed[oldName] = Object.hasOwn(changes, oldName) ? applyMergePatch(changes[oldName], change) : change;
    }
    if (aimed) {
      const existing = out[outer];
      const outerPatch = isRecord(existing) ? existing : {};
      out = { ...out, [outer]: { ...outerPatch, [inner]: aimed } };
    }
  }
  return out;
}
