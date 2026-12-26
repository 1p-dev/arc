import {
  DEFAULT_PROJECT_ID,
  hasSessionProjectAssignment,
  listProjectsForEntity,
  setSessionProjectId,
} from "../../projects/store.js";
import { isAcpSessionKey, isSubagentSessionKey, normalizeAgentId } from "../../routing/session-key.js";
import { normalizeSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";

/**
 * The Project a scheduled task belongs to, from the project graph.
 *
 * A cron job is a `scheduled_task` entity, and it is filed when it is created:
 * the dashboard's cron page calls `project.entity.created` with the Project the
 * page is showing, and the cron tool calls it with the creating chat's Project
 * (`agents/tools/cron-tool.ts`). A scheduled task is a single-Project entity, so
 * there is one answer or none.
 *
 * Undefined means the job carries no membership -- created by a route that files
 * none, such as a direct `cron.add` over the RPC -- and its runs stay where an
 * unfiled session goes, the Default Project.
 */
export function resolveCronJobProjectId(jobId: string): string | undefined {
  const id = jobId.trim();
  if (!id) {
    return undefined;
  }
  try {
    return listProjectsForEntity("scheduled_task", id)[0]?.id;
  } catch {
    // The project graph is a catalogue, not a precondition for running a task.
    return undefined;
  }
}

/**
 * File this run's sessions in the Project the job belongs to.
 *
 * A cron run session was catalogued in the Default Project whatever the job
 * said, because nothing ever wrote a `session_projects` row for it and an
 * unfiled session reads as Default. The 0.3.206 integration-5 probe read
 * `projectId: "00000000-0000-0000-0000-000000000000"` on both of its run
 * sessions while their owner agent's work sat in another Project
 * (abnormality 3, unchanged from integration-4). A scheduled task that belongs
 * to a Project should do its work there.
 *
 * The base key (`agent:<id>:cron:<jobId>`) is stamped only when nobody has filed
 * it, so moving a cron chat by hand is not undone on the next run;
 * the per-run key is fresh every run and is always stamped. A job in no Project,
 * or one whose Project is the Default, is left alone -- writing the Default
 * explicitly would turn "never filed" into "deliberately filed there" and
 * silence the stamp for ever.
 *
 * Never throws: a catalogue write must not fail a scheduled run.
 */
export function fileCronRunSessionsInJobProject(params: {
  jobId: string;
  sessionKeys: readonly string[];
  onError?: (error: unknown) => void;
}): string | undefined {
  const projectId = resolveCronJobProjectId(params.jobId);
  if (!projectId || projectId === DEFAULT_PROJECT_ID) {
    return undefined;
  }
  const keys = [...new Set(params.sessionKeys.map((key) => key.trim()).filter(Boolean))];
  for (const sessionKey of keys) {
    try {
      if (hasSessionProjectAssignment(sessionKey)) {
        continue;
      }
      setSessionProjectId(sessionKey, projectId);
    } catch (error) {
      params.onError?.(error);
    }
  }
  return projectId;
}

/**
 * True only for dedicated `agent:<agentId>:hook:*` ingress rows belonging to
 * `agentId` (never `main`, subagent, ACP, or another agent's session key).
 *
 * Mirrors `resolveCronSession`'s hook-ingress predicate (T-1210 D2): routing a
 * hook into a non-hook chat must never overwrite that chat's Project assignment.
 */
export function isHookIngressSessionKeyForAgent(sessionKey: string, agentId: string): boolean {
  const normalizedKey = normalizeSessionKey(sessionKey);
  const parsedKey = parseAgentSessionKey(normalizedKey);
  if (!parsedKey) {
    return false;
  }
  if (parsedKey.agentId !== normalizeAgentId(agentId)) {
    return false;
  }
  return !isSubagentSessionKey(normalizedKey) && !isAcpSessionKey(normalizedKey) && parsedKey.rest.startsWith("hook:");
}

/** The rule of `resolveHookSessionProjectId`, given the ids of the target agent's Projects. */
export function pickHookSessionProjectId(
  agentProjectIds: readonly string[],
  explicitProjectId?: string,
): string | undefined {
  const explicit = typeof explicitProjectId === "string" ? explicitProjectId.trim() : "";
  const picked = explicit
    ? agentProjectIds.find((id) => id === explicit)
    : agentProjectIds.length === 1
      ? agentProjectIds[0]
      : undefined;
  return picked === DEFAULT_PROJECT_ID ? undefined : picked;
}

/**
 * Resolve the Project a hook-created session should be filed in.
 *
 * Precedence:
 * 1. An explicit producer-configured `projectId` (from a persisted
 *    `webhook_endpoints` target or `hooks.mappings` config entry -- never from
 *    an inbound HTTP request body), honoured ONLY when the target agent belongs
 *    to that Project. Fails closed (returns `undefined`) if the Project does not
 *    exist, the target agent is not a member, or the Project is the Default one.
 * 2. Otherwise, the target agent's sole Project when it belongs to exactly one
 *    non-default Project. An agent in several Projects has no single answer, so
 *    this leaves it unfiled rather than guessing.
 */
export function resolveHookSessionProjectId(params: {
  agentId: string;
  explicitProjectId?: string;
}): string | undefined {
  const agentId = normalizeAgentId(params.agentId);
  if (!agentId) {
    return undefined;
  }
  try {
    const agentProjectIds = listProjectsForEntity("agent", agentId).map((project) => project.id);
    return pickHookSessionProjectId(agentProjectIds, params.explicitProjectId);
  } catch {
    return undefined;
  }
}

/**
 * File a hook-created ingress session (`agent:<agentId>:hook:*`) in its target
 * Project before the turn runs.
 *
 * Hooks dispatch through `runCronIsolatedAgentTurn` with an ephemeral random
 * `jobId` that is never linked as a `scheduled_task`, so
 * `fileCronRunSessionsInJobProject` always left hook sessions unfiled (Default
 * Project). That put a project-scoped agent's hook chat outside its own Project
 * and caused `resolveAgentProjectScope` to refuse approved `outsideRelayTargets`
 * in the agent's Project (T-1211 / T-f1a4b0e66833).
 *
 * Stamped only when unset (`!hasSessionProjectAssignment`), so moving a hook
 * chat by hand (`project_sessions`) is never undone on later POSTs, and never
 * writes `DEFAULT_PROJECT_ID` explicitly. Never throws.
 */
export function fileHookSessionInProject(params: {
  agentId: string;
  sessionKey: string;
  explicitProjectId?: string;
  onError?: (error: unknown) => void;
}): string | undefined {
  const normalizedKey = normalizeSessionKey(params.sessionKey);
  if (!normalizedKey || !isHookIngressSessionKeyForAgent(normalizedKey, params.agentId)) {
    return undefined;
  }
  try {
    if (hasSessionProjectAssignment(normalizedKey)) {
      return undefined;
    }
    const projectId = resolveHookSessionProjectId({
      agentId: params.agentId,
      explicitProjectId: params.explicitProjectId,
    });
    if (!projectId || projectId === DEFAULT_PROJECT_ID) {
      return undefined;
    }
    setSessionProjectId(normalizedKey, projectId);
    return projectId;
  } catch (error) {
    params.onError?.(error);
    return undefined;
  }
}
