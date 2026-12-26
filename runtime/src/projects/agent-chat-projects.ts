/**
 * Every project an agent's chats are in or can be filed in: what has to be asked before the agent's account pool
 * changes, since each of these projects decides whether that pool pays there. Membership alone is not the answer: a
 * channel binding, a phone line and a scheduled job each file chats in whatever project they name, a webhook can file
 * them in Default, and a chat can be moved to any project.
 *
 * It throws when any part can't be read, and never answers with a shorter list: a project left out here is a change of
 * payer nobody was told about.
 *
 * Wider on purpose than what an unassign reads (`agents/routing/agent-unassign-fallback.ts`): every stored chat that
 * isn't in the Trash counts, a finished helper included, because a message sent to it starts a turn again.
 */

import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { listAgentTargetedBindings } from "../config/bindings.js";
import type { PlayerOneConfig } from "../config/config.js";
import { dbListStoredChatsOfAgent } from "../config/sessions/sessions-db.js";
import { isHookIngressSessionKeyForAgent, pickHookSessionProjectId } from "../cron/isolated-agent/run-project.js";
import { resolveCronAgentSessionKey } from "../cron/isolated-agent/session-key.js";
import type { CronJob } from "../cron/types.js";
import { listAgentTurnEndpointTargets } from "../infra/webhook-endpoints.js";
import { memorySpaceProjectAssociations } from "../knowledge/memory-space-projects.js";
import { resolveMemorySpaceRoutingProject } from "../knowledge/memory-space-routing-project.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import { resolveInboundSessionProjectId } from "../routing/bindings.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getTrashedChatCurrentSessionIds } from "../trash/store.js";
import { listPhoneLineProjectsStrict } from "../voice/telephony/line-store.js";
import {
  DEFAULT_PROJECT_ID,
  getSessionProjectIds,
  listProjectIdsForEntities,
  listProjects,
  resolveProjectIdByIdOrName,
} from "./store.js";
import { ENGRAM_AGENT_ID } from "./types.js";

/** The projects of the agent's stored chats, those in the Trash left out. */
function projectIdsOfStoredChats(agentId: string): string[] {
  const chats = dbListStoredChatsOfAgent(agentId);
  if (chats === null) {
    throw new Error("sessions store unavailable");
  }
  const trashed = getTrashedChatCurrentSessionIds(chats.map((chat) => chat.sessionKey));
  // A key in the Trash can have a new chat under it, so only the very session that was deleted is left out.
  const present = chats.filter((chat) => !chat.sessionId || trashed.get(chat.sessionKey) !== chat.sessionId);
  return [...getSessionProjectIds(present.map((chat) => chat.sessionKey)).values()];
}

/** Where a chat is filed whose binding names `named`: in Default when that project is gone, or two share the name. */
function projectIdFiledUnder(named: string): string {
  try {
    return resolveProjectIdByIdOrName(named);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "project_not_found" || code === "project_name_ambiguous") {
      return DEFAULT_PROJECT_ID;
    }
    throw error;
  }
}

/** Where a new chat from each of the agent's channel bindings is filed, by the rule that files it. */
function projectIdsOfChannelBindings(agentId: string, cfg: PlayerOneConfig): string[] {
  return listAgentTargetedBindings(cfg.bindings)
    .filter((binding) => binding.agentId.trim() !== "" && normalizeAgentId(binding.agentId) === agentId)
    .map((binding) => {
      const accountId = binding.match.accountId?.trim();
      const named = resolveInboundSessionProjectId({
        cfg,
        agentId,
        channel: binding.match.channel,
        // No message arrives from an account called "*", so the filing rule never matches one by that name.
        accountId: accountId === "*" ? undefined : accountId,
      });
      return projectIdFiledUnder(named);
    });
}

/** The agent that does work set up for `named`: the default agent when none is named, or one that isn't set up. */
function agentDoingWorkOf(named: unknown, cfg: PlayerOneConfig): string {
  const id = typeof named === "string" && named.trim() ? normalizeAgentId(named) : undefined;
  const isSetUp = (cfg.agents?.list ?? []).some((entry) => normalizeAgentId(entry.id) === id);
  return id && isSetUp ? id : resolveDefaultAgentId(cfg);
}

/** Where a call's new chat is filed on each of the agent's phone lines: in Default when the line names no project. */
function projectIdsOfPhoneLines(agentId: string): string[] {
  return listPhoneLineProjectsStrict(agentId).map((named) => (named ? projectIdFiledUnder(named) : DEFAULT_PROJECT_ID));
}

/**
 * Where the runs of each scheduled job of the agent are filed: in the job's project, or in Default when it has none.
 * A job that is switched off counts, since switching it on again asks nothing. So does a damaged one of this agent,
 * whose payload is missing: another agent's never stands in the way.
 */
function projectIdsOfScheduledJobs(agentId: string, cfg: PlayerOneConfig, jobs: readonly CronJob[]): string[] {
  // A job set to post into a chat that is already there starts none of its own; that chat is among the stored ones.
  const jobIds = jobs
    .filter((job) => agentDoingWorkOf(job.agentId, cfg) === agentId && job.payload?.kind !== "sessionInput")
    .map((job) => job.id);
  const projectIds = listProjectIdsForEntities("scheduled_task", jobIds);
  return jobIds.flatMap((id) => projectIds.get(id) ?? [DEFAULT_PROJECT_ID]);
}

/**
 * Where the chats of the agent's webhooks are filed, by the rule that files them (`fileHookSessionInProject`): in a
 * project of the agent, else in Default. A hook that names a chat of its own, not a `hook:` one, is never filed.
 */
function projectIdsOfWebhooks(agentId: string, agentProjectIds: readonly string[], cfg: PlayerOneConfig): string[] {
  const configured: Array<{ agentId?: unknown; projectId?: unknown; sessionKey?: unknown }> = (
    cfg.hooks?.mappings ?? []
  ).filter((mapping) => (mapping.action ?? "agent") === "agent");
  return [...configured, ...listAgentTurnEndpointTargets()]
    .filter((hook) => agentDoingWorkOf(hook.agentId, cfg) === agentId)
    .map((hook) => {
      const named = typeof hook.sessionKey === "string" ? hook.sessionKey.trim() : "";
      const requestKey = named || cfg.hooks?.defaultSessionKey?.trim();
      const isFiled =
        !requestKey ||
        isHookIngressSessionKeyForAgent(resolveCronAgentSessionKey({ sessionKey: requestKey, agentId }), agentId);
      const projectId = typeof hook.projectId === "string" ? hook.projectId : undefined;
      return (isFiled ? pickHookSessionProjectId(agentProjectIds, projectId) : undefined) ?? DEFAULT_PROJECT_ID;
    });
}

/**
 * The projects Engram's sleeps are paid as. Its chats are all filed in Default, but a sleep is routed as a project of
 * the Memory Space it works on (`engram/sleep-routing-project.ts`), so Engram's pool is judged there. A shared space
 * gives every project it is linked to. An agent's own space gives its owner's project, by the rule sleeps follow. A
 * space whose sleep is switched off counts, since switching it on again asks nothing.
 */
function projectIdsOfEngramSleeps(): string[] {
  return listMemorySystems().flatMap((space) => {
    const projects = memorySpaceProjectAssociations(space);
    if (space.space_kind !== "agent") {
      return projects.map((project) => project.id);
    }
    const routed = resolveMemorySpaceRoutingProject(
      { slug: space.slug, kind: "agent", ownerAgentId: space.owner_agent_id, projects },
      // The rule compares pools for a shared space only.
      { projectPoolId: () => "" },
    );
    return routed.kind === "project" ? [routed.projectId] : [];
  });
}

/**
 * The ids of every project the agent's chats are in or can be filed in, each once: the Default Project first, then by
 * name, as the project list has them. An agent in no project works in the Default Project. `jobs` is every scheduled
 * job, those switched off included.
 */
export function listAgentChatProjectIds(params: {
  agentId: string;
  cfg: PlayerOneConfig;
  jobs: readonly CronJob[];
}): string[] {
  const agentId = normalizeAgentId(params.agentId);
  const memberOf = listProjectIdsForEntities("agent", [agentId]).get(agentId) ?? [];
  const wanted = new Set([
    ...memberOf,
    // A message on a channel account with no binding goes to the default agent, and its chat is filed in Default.
    ...(agentId === resolveDefaultAgentId(params.cfg) ? [DEFAULT_PROJECT_ID] : []),
    ...projectIdsOfStoredChats(agentId),
    ...projectIdsOfChannelBindings(agentId, params.cfg),
    ...projectIdsOfPhoneLines(agentId),
    ...projectIdsOfScheduledJobs(agentId, params.cfg, params.jobs),
    ...projectIdsOfWebhooks(agentId, memberOf, params.cfg),
    ...(agentId === ENGRAM_AGENT_ID ? projectIdsOfEngramSleeps() : []),
  ]);
  return listProjects()
    .map((project) => project.id)
    .filter((id) => wanted.has(id));
}
