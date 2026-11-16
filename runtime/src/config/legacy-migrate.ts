import { acceptedRetiredKeyPaths, applyLegacyMigrations } from "./legacy.js";
import type { PlayerOneConfig } from "./types.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

export function migrateLegacyConfig(raw: unknown): {
  config: PlayerOneConfig | null;
  changes: string[];
  /**
   * What the write of `config` must unset: the keys this build retired and
   * accepts on load (legacy.shared.ts `acceptOnLoad`). A write merges onto the
   * file as stored, and the loaded config never held them, so without this the
   * write would keep them.
   */
  unsetPaths: string[][];
} {
  const { next, changes } = applyLegacyMigrations(raw);
  if (!next) {
    return { config: null, changes: [], unsetPaths: [] };
  }
  const unsetPaths = acceptedRetiredKeyPaths(raw);
  // Validated without the runtime's defaults: the boot writes this back, and a
  // default saved into the stored config freezes it there (the old
  // contextPruning default stayed on every instance an older build wrote).
  const validated = validateConfigObjectRawWithPlugins(next);
  if (!validated.ok) {
    changes.push("Migration applied, but config still invalid; fix remaining issues manually.");
    return { config: null, changes, unsetPaths: [] };
  }
  return { config: validated.config, changes, unsetPaths };
}
