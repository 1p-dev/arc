/** The pool a `teammate` start on Arc is checked on before its chat exists: the one the chat will be stored on. */

import type { PlayerOneConfig } from "../../config/config.js";
import { type HarnessPoolScope, resolveHarnessScopeForStart } from "../../gateway/harness-pool/effective-pool.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { getSessionProjectId, resolveProjectIdByIdOrName } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { phoneLineCallPool } from "../../voice/phone-line-calls.js";
import { rowPoolInheritedFromOperator } from "../routing/session-pool-rule.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { resolveSessionToolContext } from "../tools/sessions-helpers.js";
import { planLabelTakeover } from "./label-takeover.js";
import type { AgentChatRuntimeOptions } from "./target.js";

function readText(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

type ArcStart = {
  agentId: string;
  starterKey: string;
  cfg: PlayerOneConfig;
  /** The start's own arguments: `project` (an id or a name), `poolId` and `label` are read. */
  args: Record<string, unknown>;
  options?: Pick<AgentChatRuntimeOptions, "sandboxed" | "runId" | "senderIsOwner" | "loadSessionEntry">;
};

/**
 * The session the new chat is created under: the starter, or, when the start's label is taken over from an ended
 * session below it, that session's manager. The start plans the take-over again and refuses what this one leaves.
 */
export async function startParentKey(params: ArcStart, starterKey: string): Promise<string> {
  const label = readText(params.args.label);
  if (!label || !starterKey) {
    return starterKey;
  }
  const plan = await planLabelTakeover({
    cfg: params.cfg,
    label,
    newSessionKey: `agent:${params.agentId}:subagent:a2a-pool-check`,
    callerSessionKey: starterKey,
    reach: resolveSubagentReach({
      sessionKey: starterKey,
      sandboxed: params.options?.sandboxed,
      runId: params.options?.runId,
      senderIsOwner: params.options?.senderIsOwner,
    }),
  });
  return plan.kind === "planned" ? plan.parentKey : starterKey;
}

/**
 * Mirrors `createTeamChatSession`: the pool the start names, else the one taken over from the session the chat is
 * created under, else the agent's or its project's. A named pool counts as picked: `createAgentChatRuntime` starts
 * nothing on one the project doesn't allow and the operator hasn't approved.
 */
export async function arcStartPoolScope(params: ArcStart): Promise<HarnessPoolScope> {
  const { agentId } = params;
  const project = readText(params.args.project);
  const poolId = readText(params.args.poolId);
  const load = params.options?.loadSessionEntry ?? loadSessionEntry;
  let scope: HarnessPoolScope;
  try {
    // The starter's key as the start reads it: the one it runs under, only a bare `main` spelled out. A phone call's
    // chat is filed, holds its line's pool and is named by its helpers under that key, not its canonical one.
    const starterKey = params.starterKey
      ? resolveSessionToolContext({ agentSessionKey: params.starterKey, config: params.cfg }).effectiveRequesterKey
      : "";
    // What a phone line's call starts goes under the call's own chat or is refused (`runtime-thread.ts`), so another
    // manager's pool never pays there.
    const onLinePool = phoneLineCallPool(starterKey) !== undefined;
    const parentKey = onLinePool ? starterKey : await startParentKey(params, starterKey);
    // The chat is filed in its starter's project, which on a take-over needn't be its parent's.
    const projectId = project
      ? resolveProjectIdByIdOrName(project)
      : parentKey === starterKey
        ? undefined
        : getSessionProjectId(starterKey);
    scope = resolveHarnessScopeForStart(
      {
        starterSessionKey: parentKey,
        agentId,
        ...(projectId ? { projectId } : {}),
        ...(starterKey ? { starterAgentId: resolveAgentIdFromSessionKey(starterKey) } : {}),
      },
      {
        // A chat on Arc takes over a pool proven to be the operator's choice, not only one marked so.
        loadSessionEntry: (key) => {
          const loaded = load(key);
          return loaded.entry && rowPoolInheritedFromOperator(loaded.entry)
            ? { ...loaded, entry: { ...loaded.entry, poolInheritedFromOperator: true as const } }
            : loaded;
        },
      },
    );
  } catch {
    // The start itself refuses a project or a label it can't find or read.
    scope = { agentId, ...(project ? { projectId: project } : {}) };
  }
  return poolId ? { ...scope, sessionPoolId: poolId, sessionPoolAssignedBy: "operator" } : scope;
}
