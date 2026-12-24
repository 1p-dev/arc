/** Compares the pool 4.0.74 chose with the shared pool rule (`session-pool-rule.ts`), pure and read-only. */

import { DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import {
  effectiveAllowedPoolsForProject,
  normalizePoolRuleRef,
  resolveSessionPoolChoice,
} from "../../agents/routing/session-pool-rule.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import type { ProjectPoolBinding } from "../../projects/pool-read.js";

export type PoolChat = {
  agentId: string;
  projectId: string;
  harness?: string;
  /** Whose fallback pays, where that isn't `harness`: the agent's own harness, or `arc` for an ordinary agent. */
  poolHarness?: string;
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
  poolInheritedFromOperator?: true;
};

export type PoolSettings = {
  projects: ReadonlyMap<string, ProjectPoolBinding>;
  agentPools: ReadonlyMap<string, string>;
  harnessFallback: (harness: string) => string;
  agentsSetSince: ReadonlySet<string>;
  projectsEditedSince: ReadonlySet<string>;
};

type Change = { agentId: string; projectId: string; before: string; now: string };

export type PoolChange = Change & {
  certain: boolean;
  harness: boolean;
  /** Chats that carry `before` on their own row. */
  heldByChat: boolean;
};

export type HelperChange = Change & { helperId?: string };

function agentPoolOf(chat: PoolChat, settings: PoolSettings): string | undefined {
  return normalizePoolRuleRef(settings.agentPools.get(chat.agentId));
}

/** The pool 4.0.74 chose for an ordinary or coding-harness chat. */
export function poolBefore(chat: PoolChat, settings: PoolSettings): string {
  const project = settings.projects.get(chat.projectId);
  const chatPool = normalizePoolRuleRef(chat.poolId);
  const agentPool = agentPoolOf(chat, settings);
  const projectPool = normalizePoolRuleRef(project?.defaultPoolId);
  if (!chat.harness) {
    return chatPool ?? agentPool ?? projectPool ?? DEFAULT_ACCOUNT_POOL_ID;
  }
  const listed = (project?.allowedPools ?? []).map((id) => normalizePoolRuleRef(id));
  const allowed = listed.length > 0 ? listed : [DEFAULT_ACCOUNT_POOL_ID, projectPool];
  const chatPoolCounts = chat.poolAssignedBy === "operator" || allowed.includes(chatPool);
  return (chatPoolCounts ? chatPool : undefined) ?? projectPool ?? agentPool ?? settings.harnessFallback(chat.harness);
}

/** The pool the shared rule selects from these settings; undefined where it leaves the choice to the fallback. */
function selectedPool(chat: PoolChat, settings: PoolSettings): string | undefined {
  const project = settings.projects.get(chat.projectId);
  const agentPool = agentPoolOf(chat, settings);
  const choice = resolveSessionPoolChoice(
    {
      sessionPoolId: chat.poolId,
      sessionPoolAssignedBy: chat.poolAssignedBy,
      sessionPoolInheritedFromOperator: chat.poolInheritedFromOperator,
      agentId: chat.agentId,
      projectId: chat.projectId,
    },
    {
      readProjectPoolPolicyStrict: () => (project ? { status: "present", ...project } : { status: "absent" }),
      readAgentPoolStrict: () => (agentPool ? { status: "present", poolId: agentPool } : { status: "absent" }),
      isPoolFenceSeen: () => true,
    },
  );
  return choice.kind === "selected" ? choice.poolId : undefined;
}

/** The pool the shared rule chooses now, from the same settings. */
export function poolNow(chat: PoolChat, settings: PoolSettings): string {
  const fallbackOf = chat.harness && (chat.poolHarness ?? chat.harness);
  const fallback = () =>
    fallbackOf && fallbackOf !== "arc" ? settings.harnessFallback(fallbackOf) : DEFAULT_ACCOUNT_POOL_ID;
  return selectedPool(chat, settings) ?? fallback();
}

function restsOnNoAgentPool(chat: PoolChat, settings: PoolSettings, before: string): boolean {
  const agentPools = new Map([[chat.agentId, "cleared-since"]]);
  return !agentPoolOf(chat, settings) && poolBefore(chat, { ...settings, agentPools }) !== before;
}

/** What changed for a chat like this one; ordinary chats with a pool on their own row are left out. */
export function poolChange(chat: PoolChat, settings: PoolSettings): PoolChange | undefined {
  const { agentId, projectId } = chat;
  if ((!chat.harness && chat.poolId?.trim()) || settings.agentsSetSince.has(agentId)) {
    return undefined;
  }
  const before = poolBefore(chat, settings);
  const now = poolNow(chat, settings);
  if (before === now) {
    return undefined;
  }
  const certain = !settings.projectsEditedSince.has(projectId) && !restsOnNoAgentPool(chat, settings, before);
  const heldByChat = normalizePoolRuleRef(chat.poolId) === before;
  return { agentId, projectId, before, now, certain, harness: Boolean(chat.harness), heldByChat };
}

/** What an older helper chat of another agent shows about new helpers started from its starter agent. */
export function helperChange(helper: PoolChat, starterId: string, settings: PoolSettings): HelperChange | undefined {
  const { projectId } = helper;
  const starter: PoolChat = { agentId: starterId, projectId };
  const before = agentPoolOf(starter, settings);
  const inheritedIt = helper.poolAssignedBy === "inherited" && normalizePoolRuleRef(helper.poolId) === before;
  const sameAgent = helper.agentId === starterId;
  if (!before || !inheritedIt || helper.harness || sameAgent || settings.agentsSetSince.has(starterId)) {
    return undefined;
  }
  const passedOn = poolNow(starter, settings);
  const now = poolNow({ ...helper, poolId: passedOn, poolInheritedFromOperator: undefined }, settings);
  const helperId = agentPoolOf(helper, settings) === now ? helper.agentId : undefined;
  return now === before ? undefined : { agentId: starterId, projectId, before, now, helperId };
}

/** Where the pool a starter passed on came from. */
export type PassedOnBy = "choice" | "carried" | "agent" | "project";

export type OtherProjectHelperChange = Change & {
  harness: boolean;
  passedOnBy: PassedOnBy;
  /** Set where the starter's agent's own pool was passed on. */
  starterId?: string;
  /** The helper's agent pays from its own pool now. */
  ownPool: boolean;
  /** The helper's project: its default pool, whether it has a list, and whether it allows `before`. */
  projectDefault?: string;
  projectHasList: boolean;
  projectAllowsBefore: boolean;
};

/** The chat that started a helper, with the pool it passes on to helpers, if any. */
export type HelperStarter = { agentId: string; projectId: string; poolId?: string; picked: boolean };

/**
 * What an older helper shows about new ones its agent runs in this project, started from another project: its starter
 * passed a pool on by this project's rule, or by the operator's choice, and passes none on now.
 */
export function otherProjectHelperChange(
  helper: PoolChat,
  starter: HelperStarter,
  settings: PoolSettings,
): OtherProjectHelperChange | undefined {
  const { agentId, projectId, harness, poolHarness } = helper;
  if (helper.poolAssignedBy !== "inherited" || starter.projectId === projectId) {
    return undefined;
  }
  // Without the mark, a coding-harness helper only paid from a pool its project allows.
  if (!helper.poolInheritedFromOperator && poolBefore(helper, settings) !== normalizePoolRuleRef(helper.poolId)) {
    return undefined;
  }
  const starterPool = normalizePoolRuleRef(starter.poolId);
  const poolAssignedBy = starter.picked ? "operator" : "inherited";
  const passedOn = selectedPool({ agentId: starter.agentId, projectId, poolId: starterPool, poolAssignedBy }, settings);
  const byChoice = starter.picked && passedOn === starterPool;
  const child: PoolChat = { agentId, projectId, harness, poolHarness };
  const before = poolNow(
    {
      ...child,
      poolId: passedOn,
      poolAssignedBy: "inherited",
      ...(byChoice ? { poolInheritedFromOperator: true as const } : {}),
    },
    settings,
  );
  // The older helper's own row is what shows that a pool was passed on this way.
  if (passedOn !== before || normalizePoolRuleRef(helper.poolId) !== before) {
    return undefined;
  }
  const now = poolNow(child, settings);
  if (now === before) {
    return undefined;
  }
  const byAgent = normalizePoolRuleRef(settings.agentPools.get(starter.agentId)) === before;
  const passedOnBy = byChoice ? "choice" : starterPool === before ? "carried" : byAgent ? "agent" : "project";
  const project = settings.projects.get(projectId);
  return {
    agentId,
    projectId,
    before,
    now,
    harness: Boolean(harness),
    passedOnBy,
    ...(passedOnBy === "agent" ? { starterId: starter.agentId } : {}),
    ownPool: agentPoolOf(helper, settings) === now,
    projectDefault: normalizePoolRuleRef(project?.defaultPoolId),
    projectHasList: Boolean(project?.allowedPools?.length),
    projectAllowsBefore: effectiveAllowedPoolsForProject(project ?? {}).includes(before),
  };
}
