import { LEGACY_CONFIG_MIGRATIONS } from "./legacy.migrations.js";
import { LEGACY_CONFIG_RULES } from "./legacy.rules.js";
import type { LegacyConfigRule } from "./legacy.shared.js";
import type { LegacyConfigIssue } from "./types.js";

function getPathValue(root: Record<string, unknown>, path: string[]): unknown {
  let cursor: unknown = root;
  for (const key of path) {
    if (!cursor || typeof cursor !== "object") {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/** The legacy rules a config matches. */
function matchedLegacyConfigRules(raw: unknown, sourceRaw?: unknown): LegacyConfigRule[] {
  if (!raw || typeof raw !== "object") {
    return [];
  }
  const root = raw as Record<string, unknown>;
  const sourceRoot = sourceRaw && typeof sourceRaw === "object" ? (sourceRaw as Record<string, unknown>) : root;
  const matched: LegacyConfigRule[] = [];
  for (const rule of LEGACY_CONFIG_RULES) {
    const cursor = getPathValue(root, rule.path);
    if (cursor !== undefined && (!rule.match || rule.match(cursor, root))) {
      if (rule.requireSourceLiteral) {
        const sourceCursor = getPathValue(sourceRoot, rule.path);
        if (sourceCursor === undefined) {
          continue;
        }
        if (rule.match && !rule.match(sourceCursor, sourceRoot)) {
          continue;
        }
      }
      matched.push(rule);
    }
  }
  return matched;
}

export function findLegacyConfigIssues(raw: unknown, sourceRaw?: unknown): LegacyConfigIssue[] {
  return matchedLegacyConfigRules(raw, sourceRaw).map((rule) => ({ path: rule.path.join("."), message: rule.message }));
}

/**
 * What validation makes of a config's legacy entries: the issues that refuse
 * it, and the copy it checks. A key this build retired and accepts on load
 * (a rule's `acceptOnLoad`) is taken out of a copy rather than refusing the
 * config, and one it accepts as stored (`acceptAsStored`) stays in it; the
 * config as given is never changed.
 */
export function legacyIssuesForValidation(raw: unknown): { refused: LegacyConfigIssue[]; checked: unknown } {
  const matched = matchedLegacyConfigRules(raw);
  const refused = matched
    .filter((rule) => !rule.acceptOnLoad && !rule.acceptAsStored)
    .map((rule) => ({ path: rule.path.join("."), message: rule.message }));
  const accepted = matched.filter((rule) => rule.acceptOnLoad);
  if (accepted.length === 0 || !raw || typeof raw !== "object") {
    return { refused, checked: raw };
  }
  const checked = structuredClone(raw) as Record<string, unknown>;
  for (const rule of accepted) {
    rule.acceptOnLoad?.(checked);
  }
  return { refused, checked };
}

/**
 * The paths of the keys this build retired and accepts on load that a config
 * holds: what the boot's legacy migration write must unset, since a write
 * merges onto the file as stored. The config given is not changed.
 */
export function acceptedRetiredKeyPaths(raw: unknown): string[][] {
  const accepted = matchedLegacyConfigRules(raw).filter((rule) => rule.acceptOnLoad);
  if (accepted.length === 0 || !raw || typeof raw !== "object") {
    return [];
  }
  const copy = structuredClone(raw) as Record<string, unknown>;
  return accepted.flatMap((rule) => rule.acceptOnLoad?.(copy) ?? []);
}

export function applyLegacyMigrations(raw: unknown): {
  next: Record<string, unknown> | null;
  changes: string[];
} {
  if (!raw || typeof raw !== "object") {
    return { next: null, changes: [] };
  }
  const next = structuredClone(raw) as Record<string, unknown>;
  const changes: string[] = [];
  for (const migration of LEGACY_CONFIG_MIGRATIONS) {
    migration.apply(next, changes);
  }
  if (changes.length === 0) {
    return { next: null, changes: [] };
  }
  return { next, changes };
}
