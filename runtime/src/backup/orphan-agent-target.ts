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

/**
 * True when `agentId` is known anywhere on this Arc:
 * - composed `1p.json` / agent config (`agentApplier.exists`)
 * - local-resource-principal registration cache
 * - `agent_harnesses` table (including unavailable harness rows)
 * - on-disk agent profile (`agents/<id>/profile.json`)
 * - chat catalogue (`session_index`, catching runtime/manager agents)
 * - on-disk session store for `agentId`
 */
export function isKnownAgentOnTarget(agentId: string): boolean {
  if (!agentId) {
    return false;
  }
  try {
    if (hasApplier("agent") && getApplier("agent").exists(agentId)) {
      return true;
    }
  } catch {
    // Store/config unavailable in isolated unit tests.
  }
  try {
    if (agentPrincipalOnRegistration(agentId) !== null) {
      return true;
    }
  } catch {
    // Config unreadable or uninitialized.
  }
  try {
    if (getAgentHarnessOrUnavailable(agentId) !== undefined) {
      return true;
    }
  } catch {
    // Orchestration DB uninitialized in isolated unit tests.
  }
  try {
    if (readAgentProfile(agentId) !== null) {
      return true;
    }
  } catch {
    // State dir unreadable.
  }
  try {
    if (listChats({ agentId, limit: 1 }).length > 0) {
      return true;
    }
  } catch {
    // Chat catalogue DB uninitialized in isolated unit tests.
  }
  try {
    if (existsSync(sessionStorePathForAgent(agentId))) {
      return true;
    }
  } catch {
    // Session store path unavailable.
  }
  return false;
}

/**
 * Every `agent:<id>` referenced in `entities`' dependencies (or `extraDeps`)
 * that is known anywhere on this target Arc. Checked once per plan/apply so
 * each unique agent id is probed at most once.
 */
export function knownTargetAgentIdsForDeps(deps: Iterable<string>): Set<string> {
  const checked = new Set<string>();
  const known = new Set<string>();
  for (const dep of deps) {
    const parsed = parseDepId(dep);
    if (!parsed || parsed.type !== "agent" || checked.has(parsed.id)) {
      continue;
    }
    checked.add(parsed.id);
    if (isKnownAgentOnTarget(parsed.id)) {
      known.add(parsed.id);
    }
  }
  return known;
}

export function knownTargetAgentIdsForManifest(
  entities: ReadonlyArray<{ deps?: readonly string[] }>,
  extraDeps: Iterable<string> = [],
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
  return knownTargetAgentIdsForDeps(allDeps);
}
