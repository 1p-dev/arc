import { acceptedRetiredKeyPaths, applyLegacyMigrations } from "./legacy.js";
import { resolveIsNixMode } from "./paths.js";
import type { LegacyConfigIssue, PlayerOneConfig } from "./types.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

export function migrateLegacyConfig(
  raw: unknown,
  options?: { env?: NodeJS.ProcessEnv },
): {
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
  const validated = validateConfigObjectRawWithPlugins(next, { env: options?.env });
  if (!validated.ok) {
    changes.push("Migration applied, but config still invalid; fix remaining issues manually.");
    return { config: null, changes, unsetPaths: [] };
  }
  return { config: validated.config, changes, unsetPaths };
}

/**
 * The legacy changes this boot's own `migrateLegacyConfig` will apply cleanly,
 * or null when that migration is not the whole story.
 *
 * Read-only by construction: `applyLegacyMigrations` works on a clone and
 * nothing here writes. Returns non-null only when not in Nix mode (where boot
 * refuses to rewrite), at least one legacy issue was detected, and migrating
 * `parsed` (and `resolved`, when provided) produces a valid config. Any other
 * validation error, any legacy entry auto-migration cannot rewrite (such as an
 * `$include`-sourced key or a non-object legacy value), or an invalid key only
 * present in `resolved` leaves the result null.
 */
export function pendingLegacyConfigMigration(params: {
  parsed: unknown;
  resolved?: unknown;
  legacyIssues: ReadonlyArray<LegacyConfigIssue>;
  env?: NodeJS.ProcessEnv;
}): { changes: string[] } | null {
  if (params.legacyIssues.length === 0 || resolveIsNixMode(params.env)) {
    return null;
  }
  const migratedParsed = migrateLegacyConfig(params.parsed, { env: params.env });
  if (!migratedParsed.config || migratedParsed.changes.length === 0) {
    return null;
  }
  if (params.resolved !== undefined && params.resolved !== params.parsed) {
    const resolvedCandidate = applyLegacyMigrations(params.resolved).next ?? params.resolved;
    if (!validateConfigObjectRawWithPlugins(resolvedCandidate, { env: params.env }).ok) {
      return null;
    }
  }
  return { changes: migratedParsed.changes };
}
