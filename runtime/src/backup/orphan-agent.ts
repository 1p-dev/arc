// Pure rules for soft orphaned-agent dependencies during backup restore.
//
// An archive exported from an Arc whose old chats, workspaces, jobs or
// scheduled tasks still name an agent deleted long ago carries those items
// without an `agent:<id>` entity ("a copy is a copy"). Such a dependency is
// soft ONLY when:
//   1. the id is a valid canonical agent id and never a reserved, system,
//      built-in or seeded-harness agent id;
//   2. the agent was genuinely absent from the archive manifest (never an
//      archive agent dropped as corrupt or tampered during validation);
//   3. the agent is unknown on the target Arc (not in 1p.json, local-resource
//      principals, harness rows, agent profiles, chat catalogue or session
//      store).
//
// Every other missing dependency stays blocking.

import { isSeededHarnessAgentId } from "../agents/agent-harness/seeded.js";
import { GENERIC_WORKER_AGENT_ID, isRequiredSystemAgentId } from "../agents/policy/system-agents.js";
import { BUILTIN_PROFILES } from "../agents/registry/builtin-profiles.js";
import { DEFAULT_AGENT_ID, isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { parseDepId, type EntityType } from "./manifest.js";

const RESERVED_ORPHAN_AGENT_IDS: ReadonlySet<string> = new Set([
  DEFAULT_AGENT_ID,
  "default",
  GENERIC_WORKER_AGENT_ID,
  ...BUILTIN_PROFILES.map((profile) => profile.agentId),
]);

/**
 * True when `agentId` is a valid, canonical, non-reserved agent id that could
 * legitimately belong to a deleted ordinary agent. Reserved, system, built-in,
 * seeded-harness, and non-canonical ids are never accepted as orphans.
 */
export function isValidOrphanAgentId(agentId: string): boolean {
  if (!isValidAgentId(agentId) || normalizeAgentId(agentId) !== agentId) {
    return false;
  }
  if (
    RESERVED_ORPHAN_AGENT_IDS.has(agentId) ||
    isRequiredSystemAgentId(agentId) ||
    isSeededHarnessAgentId(agentId)
  ) {
    return false;
  }
  return true;
}

/**
 * True when `dep` is a soft orphaned-agent dependency: an `agent:<id>` key
 * whose id is valid and non-reserved, absent from the archive's own manifest
 * (so a corrupt/unrestorable archive agent stays blocking), and neither live
 * nor known anywhere on the target Arc.
 */
export function isSoftOrphanAgentDep(
  dep: string,
  options: {
    /** Keys present in the raw archive manifest (including any unrestorable/corrupt entries). */
    archivedKeys: ReadonlySet<string>;
    /** Agent ids known anywhere on the target Arc (roster, harness, profile, session layer). */
    knownTargetAgentIds?: ReadonlySet<string>;
    /** Explicit live dependency mappings (`entityIdMap` / auto-mapped live agents). */
    liveDependencyIdByKey?: Readonly<Record<string, string>>;
  },
): boolean {
  const parsed = parseDepId(dep);
  if (!parsed || parsed.type !== "agent") {
    return false;
  }
  if (!isValidOrphanAgentId(parsed.id)) {
    return false;
  }
  if (options.archivedKeys.has(dep)) {
    return false;
  }
  if (options.liveDependencyIdByKey?.[dep]) {
    return false;
  }
  if (options.knownTargetAgentIds?.has(parsed.id)) {
    return false;
  }
  return true;
}

/**
 * Distinct entities with at least one `orphan_agent` warning, counted by
 * entity kind. When `includedKeys` is passed, only entities in that set (e.g.
 * `create`/`overwrite` operations) are counted.
 */
export function orphanAgentCountsByKind(
  warnings: ReadonlyArray<{ code: string; entityKey?: string }>,
  includedKeys?: ReadonlySet<string>,
): Partial<Record<EntityType, number>> {
  const seen = new Set<string>();
  const counts: Partial<Record<EntityType, number>> = {};
  for (const warning of warnings) {
    if (warning.code !== "orphan_agent" || !warning.entityKey) {
      continue;
    }
    if (includedKeys && !includedKeys.has(warning.entityKey)) {
      continue;
    }
    if (seen.has(warning.entityKey)) {
      continue;
    }
    seen.add(warning.entityKey);
    const parsed = parseDepId(warning.entityKey);
    if (!parsed) {
      continue;
    }
    counts[parsed.type] = (counts[parsed.type] ?? 0) + 1;
  }
  return counts;
}
