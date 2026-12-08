// Target-side live agent lookup for soft orphaned-agent detection.
//
// Kept separate from `orphan-agent.ts` so `planner.ts` stays pure (no store
// or filesystem reads). Checks every authority on this Arc that knows an
// agent id -- not only `1p.json` -- so a crafted archive cannot plant a chat
// under an internal, runtime, or harness agent's session-key prefix as an
// "orphan".

import { existsSync } from "node:fs";
import { getAgentHarnessOrUnavailable } from "../agents/agent-harness/store.js";
import { readAgentProfile } from "../agents/agent-registry.js";
import { agentPrincipalOnRegistration } from "../agents/policy/local-resource-principal.js";
import { listChats } from "../chat-catalog/store.js";
import { sessionStorePathForAgent } from "../sessions/session-restore.js";
import { getApplier, hasApplier } from "./apply.js";
import { parseDepId } from "./manifest.js";

export interface TargetAgentProbes {
  existsInConfig: (agentId: string) => boolean;
  existsInPrincipalCache: (agentId: string) => boolean;
  existsInHarnessStore: (agentId: string) => boolean;
  existsInProfile: (agentId: string) => boolean;
  existsInChatCatalog: (agentId: string) => boolean;
  existsInSessionStore: (agentId: string) => boolean;
}

const DEFAULT_TARGET_AGENT_PROBES: TargetAgentProbes = {
  existsInConfig: (agentId) => hasApplier("agent") && getApplier("agent").exists(agentId),
  existsInPrincipalCache: (agentId) => agentPrincipalOnRegistration(agentId) !== null,
  existsInHarnessStore: (agentId) => getAgentHarnessOrUnavailable(agentId) !== undefined,
  existsInProfile: (agentId) => readAgentProfile(agentId) !== null,
  existsInChatCatalog: (agentId) => listChats({ agentId, limit: 1 }).length > 0,
  existsInSessionStore: (agentId) => existsSync(sessionStorePathForAgent(agentId)),
};

/**
 * True when `agentId` is known anywhere on this Arc:
 * - composed `1p.json` / agent config (`agentApplier.exists`)
 * - local-resource-principal registration cache
 * - `agent_harnesses` table (including unavailable harness rows)
 * - on-disk agent profile (`agents/<id>/profile.json`)
 * - chat catalogue (`session_index`, catching runtime/manager agents)
 * - on-disk session store for `agentId`
 *
 * Fails closed: if any authority probe throws (locked DB, unreadable config or
 * profile, broken session store), returns `true` so the dependency stays a
 * blocking `missing_dependency` rather than downgrading a live agent to orphan.
 */
export function isKnownAgentOnTarget(agentId: string, probes: Partial<TargetAgentProbes> = {}): boolean {
  if (!agentId) {
    return false;
  }
  const effective: TargetAgentProbes = { ...DEFAULT_TARGET_AGENT_PROBES, ...probes };
  const checks: ReadonlyArray<(id: string) => boolean> = [
    effective.existsInConfig,
    effective.existsInPrincipalCache,
    effective.existsInHarnessStore,
    effective.existsInProfile,
    effective.existsInChatCatalog,
    effective.existsInSessionStore,
  ];
  for (const check of checks) {
    try {
      if (check(agentId)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Every `agent:<id>` referenced in `entities`' dependencies (or `extraDeps`)
 * that is known anywhere on this target Arc. Checked once per plan/apply so
 * each unique agent id is probed at most once.
 */
export function knownTargetAgentIdsForDeps(
  deps: Iterable<string>,
  probes: Partial<TargetAgentProbes> = {},
): Set<string> {
  const checked = new Set<string>();
  const known = new Set<string>();
  for (const dep of deps) {
    const parsed = parseDepId(dep);
    if (!parsed || parsed.type !== "agent" || checked.has(parsed.id)) {
      continue;
    }
    checked.add(parsed.id);
    if (isKnownAgentOnTarget(parsed.id, probes)) {
      known.add(parsed.id);
    }
  }
  return known;
}

export function knownTargetAgentIdsForManifest(
  entities: ReadonlyArray<{ deps?: readonly string[] }>,
  extraDeps: Iterable<string> = [],
  probes: Partial<TargetAgentProbes> = {},
): Set<string> {
  const allDeps: string[] = [];
  for (const entity of entities) {
    for (const dep of entity.deps ?? []) {
      allDeps.push(dep);
    }
  }
  for (const dep of extraDeps) {
    allDeps.push(dep);
  }
  return knownTargetAgentIdsForDeps(allDeps, probes);
}
