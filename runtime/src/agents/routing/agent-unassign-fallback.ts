/**
 * What an agent's work pays from once its own pool (`agent_pools`) is taken
 * away: asks the shared pool rule for each project the agent is linked to or
 * has a chat in, idle or not, as a turn would with no agent pool, and names
 * every next pool and who pays. With no project pool, a harness agent's chats on a
 * coding harness go on to its harness's own pool or list, and its chats and tasks
 * on Arc to Default Pool.
 *
 * Refuses when work the agent's own pool pays for now would land on Default
 * Pool although its project names its own pools, or on a pool that no longer
 * exists, and when anything the answer depends on can't be read. A project that
 * sets the agent's pool aside already pays from its next pool, so it is named
 * but never refused.
 *
 * Used by `assign_pool(scope="agent", poolId=null)` on the `routing` tool and
 * again by `applyPoolAssignRequest` when the card is approved.
 */

import { harnessDisplayName } from "../../canon/harnesses/index.js";
import type { PoolAssignNextPool } from "../../canon/permission-requests-pool-assign.js";
import { loadConfig } from "../../config/config.js";
import { dbListSessionsOfAgent } from "../../config/sessions/sessions-db.js";
import { resolveEffectiveHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readProjectPoolPolicyStrict } from "../../projects/pool-read.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  getProject,
  getSessionProjectIds,
  listProjectIdsForEntities,
  type Project,
} from "../../projects/store.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isTeamExcludedSessionKey } from "../../sessions/session-lineage.js";
import { getTrashedChatCurrentSessionIds } from "../../trash/store.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { resolveAgentName } from "../agent-name.js";
import { describePoolPayer, effectiveAllowedPoolsForProject } from "./active-pool.js";
import { readAuthStoreStrict } from "./pool-accounts-left.js";
import { POOL_CHECK_FAILED } from "./pool-users.js";
import {
  type AgentPoolReadResult,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  readAgentPoolStrict,
} from "./pools-store.js";
import { resolveSessionPoolChoice } from "./session-pool-rule.js";
import { openRoutingStoreHandle } from "./store.js";

const log = createSubsystemLogger("routing/pool-assign");

/** Refusal code when unassigning an agent's pool would fall back to Default Pool while that project names its own pools. */
export const POOL_UNASSIGN_DEFAULT_REFUSED = "pool_unassign_fallback_default";

/** Refusal code when the pool an agent's work would pay from next no longer exists, so that work would stop. */
export const POOL_UNASSIGN_NEXT_MISSING = "pool_unassign_next_missing";

/** Project names one next pool lists before the rest are counted, so a card stays within its list limit. */
const MAX_PROJECT_NAMES = 40;

export type AgentUnassignFallbackResult =
  | { ok: true; agentName: string; nextPools: PoolAssignNextPool[] }
  | {
      ok: false;
      /** `POOL_CHECK_FAILED`: something couldn't be read, so the next payer is unknown. */
      code: typeof POOL_UNASSIGN_DEFAULT_REFUSED | typeof POOL_UNASSIGN_NEXT_MISSING | typeof POOL_CHECK_FAILED;
      agentName: string;
      message: string;
      projectNames: string[];
      projectPoolNames: string[];
    };

type NextPool = Omit<PoolAssignNextPool, "projects"> & { missing?: true };

/** What is read of a project here; an agent in no project gets the default one, with no pools of its own. */
type ProjectPools = Pick<Project, "id" | "name" | "defaultPoolId" | "allowedPools">;

function plainName(raw: string | undefined): string | undefined {
  return (
    raw
      ?.replace(/\p{Cc}+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim() || undefined
  );
}

function agentDisplayName(agentId: string): string {
  try {
    return plainName(resolveAgentName({}, agentId)) ?? agentId;
  } catch {
    return agentId;
  }
}

function nextPoolOf(poolId: string): NextPool {
  const pool = readAccountPool(poolId);
  if (!pool && poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    return { poolId, poolName: poolId, payerSummary: `a missing pool (${poolId})`, missing: true };
  }
  const { id, name, isDefault } = pool ?? { id: poolId, name: DEFAULT_ACCOUNT_POOL_NAME, isDefault: true };
  return { poolId: id, poolName: name, payerSummary: describePoolPayer({ id, name, isDefault }) };
}

const noAgentPool = (): AgentPoolReadResult => ({ status: "absent" });

/** Does the agent's own pool pay for its work in this project now (Rule 3)? Throws when that can't be read. */
function agentPoolPaysInProject(agentId: string, projectId: string): boolean {
  const choice = resolveSessionPoolChoice(
    { agentId, projectId },
    { readProjectPoolPolicyStrict, readAgentPoolStrict, isPoolFenceSeen: () => true },
  );
  if (choice.kind === "unreadable") {
    throw new Error(
      `account pool of agent ${agentId} in project ${projectId} unavailable: ${choice.error ?? "unknown"}`,
    );
  }
  return choice.kind === "selected" && choice.source === "agent";
}

/**
 * What the agent's work in one project pays from without an agent pool: one pool, or two for a harness agent whose
 * harness's pool isn't Default Pool, since its chats on Arc never use that one. Throws when that can't be read.
 */
function nextPoolsInProject(agentId: string, harness: string | undefined, projectId: string): NextPool[] {
  const choice = resolveSessionPoolChoice(
    { agentId, projectId },
    { readProjectPoolPolicyStrict, readAgentPoolStrict: noAgentPool, isPoolFenceSeen: () => true },
  );
  if (choice.kind === "unreadable") {
    throw new Error(`pool settings of project ${projectId} unavailable: ${choice.error ?? "unknown"}`);
  }
  if (choice.kind === "selected") {
    return [nextPoolOf(choice.poolId)];
  }
  if (!harness) {
    return [nextPoolOf(DEFAULT_ACCOUNT_POOL_ID)];
  }
  const settled = resolveEffectiveHarnessPool(
    { harness, poolHarness: harness, scope: { agentId, projectId }, store: readAuthStoreStrict(), cfg: loadConfig() },
    { readAgentPoolStrict: noAgentPool },
  );
  if (settled.unreadable) {
    throw new Error(`account pool setting of ${harnessDisplayName(harness)} unavailable`);
  }
  const onArc = nextPoolOf(DEFAULT_ACCOUNT_POOL_ID);
  const name = harnessDisplayName(harness);
  const onHarness =
    settled.source === "legacy"
      ? { poolName: `${name}'s own accounts`, payerSummary: `the accounts ${name} uses without a pool` }
      : nextPoolOf(settled.pool.id);
  return "poolId" in onHarness && onHarness.poolId === onArc.poolId
    ? [onArc]
    : [
        { ...onHarness, chats: "harness" },
        { ...onArc, chats: "arc" },
      ];
}

/** The pools a project names for itself, Default Pool left out. */
function namedPoolIdsOf(project: ProjectPools): string[] {
  const named = [
    ...(project.defaultPoolId ? [project.defaultPoolId] : []),
    ...effectiveAllowedPoolsForProject(project),
  ];
  return [...new Set(named.map((id) => id.trim().toLowerCase()))].filter((id) => id && id !== DEFAULT_ACCOUNT_POOL_ID);
}

function listNames(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Project names as a card carries them: each once and at most 120 characters, so approval compares like with like. */
function cardProjectNames(names: readonly string[]): string[] {
  const unique = [...new Set(names.map((name) => name.slice(0, 120).trim()))];
  return unique.length <= MAX_PROJECT_NAMES
    ? unique
    : [...unique.slice(0, MAX_PROJECT_NAMES), `${unique.length - MAX_PROJECT_NAMES} more`];
}

/** Every next pool once `agentId`'s own pool is unassigned, one entry per pool, or why it is refused. */
export function resolveAgentUnassignFallback(rawAgentId: string): AgentUnassignFallbackResult {
  // The id `agent_pools` is keyed by, so the project links and the harness are read for the same agent.
  const agentId = normalizeAgentId(rawAgentId);
  const agentName = agentDisplayName(agentId);
  try {
    return settleAgentUnassignFallback(agentId, agentName);
  } catch (error) {
    log.warn(`evt=agent-unassign-next-pool-unreadable agent=${agentId} error=${String(error)}`);
    return {
      ok: false,
      code: POOL_CHECK_FAILED,
      agentName,
      projectNames: [],
      projectPoolNames: [],
      message: `Arc couldn't check what ${agentName} would pay from next, so its pool wasn't unassigned. Try again in a moment.`,
    };
  }
}

/**
 * The keys of the agent's chats that can still run a turn: those with work going, and its idle ones. An idle chat pays
 * again on its next message; a finished helper, a finished scheduled, flow or API run, and a chat in the Trash don't.
 */
function chatKeysOfAgent(agentId: string): string[] {
  const sessions = dbListSessionsOfAgent(agentId);
  if (sessions === null) {
    throw new Error("sessions store unavailable");
  }
  const idleChats = sessions.filter((row) => row.idle && !isTeamExcludedSessionKey(row.sessionKey));
  const trashed = getTrashedChatCurrentSessionIds(idleChats.map((row) => row.sessionKey));
  const inTrash = (row: (typeof sessions)[number]) =>
    trashed.has(row.sessionKey) && trashed.get(row.sessionKey) === row.sessionId;
  return [...sessions.filter((row) => !row.idle), ...idleChats.filter((row) => !inTrash(row))].map(
    (row) => row.sessionKey,
  );
}

/** The projects the agent works in: those it is linked to, and those its chats are in. */
function projectsOfAgent(agentId: string): Project[] {
  const ids = new Set([
    ...(listProjectIdsForEntities("agent", [agentId]).get(agentId) ?? []),
    ...getSessionProjectIds(chatKeysOfAgent(agentId)).values(),
  ]);
  return [...ids].map((id) => getProject(id)).filter((project) => project !== null);
}

function settleAgentUnassignFallback(agentId: string, agentName: string): AgentUnassignFallbackResult {
  if (!openRoutingStoreHandle()) {
    throw new Error("routing store unavailable");
  }
  const harness = getAgentHarness(agentId)?.harness;
  const known = projectsOfAgent(agentId);
  const projects: ProjectPools[] = known.length > 0 ? known : [{ id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME }];

  const byPool = new Map<string, { next: NextPool; projects: string[] }>();
  const refusedProjects: string[] = [];
  const refusedPoolIds = new Set<string>();
  for (const project of projects) {
    const projectName = plainName(project.name) ?? project.id;
    const paysNow = agentPoolPaysInProject(agentId, project.id);
    const namedPoolIds = namedPoolIdsOf(project);
    for (const next of nextPoolsInProject(agentId, harness, project.id)) {
      if (paysNow && next.missing) {
        const work = next.chats === "harness" ? "its chats on a coding harness" : "its work";
        return {
          ok: false,
          code: POOL_UNASSIGN_NEXT_MISSING,
          agentName,
          projectNames: [projectName],
          projectPoolNames: [next.poolName],
          message: `Refused: unassigning ${agentName} would leave ${work} in ${projectName} on account pool ${next.poolName}, which no longer exists. Choose another pool for ${next.chats === "harness" && harness ? harnessDisplayName(harness) : projectName} first. Nothing was changed.`,
        };
      }
      if (paysNow && next.poolId === DEFAULT_ACCOUNT_POOL_ID && namedPoolIds.length > 0) {
        refusedProjects.push(projectName);
        namedPoolIds.forEach((id) => refusedPoolIds.add(id));
        continue;
      }
      const key = `${next.chats ?? ""}:${next.poolId ?? ""}`;
      const entry = byPool.get(key) ?? { next, projects: [] };
      entry.projects.push(projectName);
      byPool.set(key, entry);
    }
  }

  if (refusedProjects.length > 0) {
    const poolNames = [...refusedPoolIds].map((id) => nextPoolOf(id).poolName);
    const where = listNames(refusedProjects);
    const own = readAgentPoolStrict(agentId);
    const ownPoolId = own.status === "present" ? own.poolId.trim().toLowerCase() : undefined;
    const otherPoolNames = [...refusedPoolIds].filter((id) => id !== ownPoolId).map((id) => nextPoolOf(id).poolName);
    // An agent's own pool pays in every project it works in, so another one is only the answer for an agent in one project.
    const instead =
      projects.length === 1 && otherPoolNames.length > 0
        ? `Assign ${agentName} to ${otherPoolNames.join(" or ")} instead.`
        : `Choose another default pool for ${where} first.`;
    return {
      ok: false,
      code: POOL_UNASSIGN_DEFAULT_REFUSED,
      agentName,
      projectNames: refusedProjects,
      projectPoolNames: poolNames,
      message: `Refused: unassigning ${agentName} would move its work in ${where} to Default Pool, while ${where} ${refusedProjects.length === 1 ? "names its" : "name their"} own ${poolNames.length === 1 ? "pool" : "pools"} (${listNames(poolNames)}). ${instead} Nothing was changed.`,
    };
  }
  return {
    ok: true,
    agentName,
    nextPools: [...byPool.values()].map(({ next, projects: names }) => ({
      ...next,
      projects: cardProjectNames(names),
    })),
  };
}
