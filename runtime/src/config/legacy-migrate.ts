import { applyLegacyMigrations } from "./legacy.js";
import type { PlayerOneConfig } from "./types.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

export function migrateLegacyConfig(raw: unknown): {
  config: PlayerOneConfig | null;
  changes: string[];
} {
  const { next, changes } = applyLegacyMigrations(raw);
  if (!next) {
    return { config: null, changes: [] };
  }
  // Validated without the runtime's defaults: the boot writes this back, and a
  // default saved into the stored config freezes it there (the old
  // contextPruning default stayed on every instance an older build wrote).
  const validated = validateConfigObjectRawWithPlugins(next);
  if (!validated.ok) {
    changes.push("Migration applied, but config still invalid; fix remaining issues manually.");
    return { config: null, changes };
  }
  return { config: validated.config, changes };
}
