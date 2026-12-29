import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { ChatPictureError } from "../../sidebar/chat-picture.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import { readWorkspaceFileBounded } from "../../workspaces/files.js";
import { getAgentWorkspaceIdSync } from "../../workspaces/manager.js";
import { callerIsJailed, resolveAccessibleRef, resolveToolWorkspaceId } from "../../workspaces/tools/shared.js";
import { resolveEffectiveToolPolicy, resolveSubagentToolPolicyForSession } from "../pi-tools.policy.js";
import { resolveSessionProjectWorkspace } from "../session-project-workspace.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../tool-policy.js";
import { currentTurnUseScope } from "../turn-use-scope.js";
import { allowlistFromConfig } from "./policy/allowlist.js";
import { checkOutsideTurnToolCall } from "./policy/outside-turn-gate.js";

/** Who asks, and in which turn. `sessionKey` is the chat's own key, as its row has it. */
export type ChatPictureFileCaller = Pick<WorkspaceCallerContext, "sessionId" | "sandboxed" | "runId"> & {
  agentId: string;
  sessionKey: string;
  config?: PlayerOneConfig;
  modelProvider?: string;
  modelId?: string;
};

/** The tool that reads a workspace's files: whoever may not call it in this turn gets no picture from one either. */
const READING_TOOL = "workspace_read_file";

const NOT_IN_THIS_TURN = "You can't read workspace files in this turn, so the picture can't come from one.";
const OUTSIDE_THE_PLACES =
  "The image must be a file in your own workspace or in the workspace of this chat's project. Give its path relative to that workspace.";

/** THE PLACES an image may come from: the agent's own, and that of the project this chat is in. */
function isAllowedPlace(workspaceId: string, { agentId, sessionKey }: ChatPictureFileCaller): boolean {
  return (
    workspaceId === getAgentWorkspaceIdSync(agentId) ||
    workspaceId === resolveSessionProjectWorkspace(sessionKey)?.workspaceId
  );
}

/**
 * Whether the agent could call the reading tool in this turn, by the gate and
 * the policies that decide it. A group's own policy is not asked: no turn in a
 * group chat passes the gate. The gateway's deny list counts in every turn,
 * also one that did not come through that door, since nothing here tells which
 * did.
 */
function mayReadInThisTurn(caller: ChatPictureFileCaller): boolean {
  const { agentId, sessionKey, runId, sandboxed, modelProvider, modelId } = caller;
  const turn = { agentId, sessionKey, runId, sandboxed, useContext: currentTurnUseScope() };
  if (!checkOutsideTurnToolCall({ toolName: READING_TOOL, ...turn }).allowed) {
    return false;
  }
  const config = caller.config ?? loadConfig();
  // The agent's allowlist, which a run's tools and tools_load are held to; null is no limit, empty is nothing.
  const allowlist = allowlistFromConfig(config, agentId);
  if (allowlist?.size === 0) {
    return false;
  }
  const policy = resolveEffectiveToolPolicy({ config, sessionKey, agentId, modelProvider, modelId });
  return isToolAllowedByPolicies(READING_TOOL, [
    allowlist ? { allow: [...allowlist] } : undefined,
    { deny: config.gateway?.tools?.deny },
    mergeAlsoAllowPolicy(resolveToolProfilePolicy(policy.profile), policy.profileAlsoAllow),
    mergeAlsoAllowPolicy(resolveToolProfilePolicy(policy.providerProfile), policy.providerProfileAlsoAllow),
    policy.globalPolicy,
    policy.globalProviderPolicy,
    policy.agentPolicy,
    policy.agentProviderPolicy,
    isSubagentSessionKey(sessionKey) ? resolveSubagentToolPolicyForSession(config, sessionKey) : undefined,
  ]);
}

/**
 * Read the file an agent named for its chat's picture, or answer null when it
 * is larger than `maxBytes`. Which workspace is meant, whether the agent may
 * use it and where the file really is are decided by the same code as for the
 * reading tool; what is added is that only two workspaces count.
 */
export async function readChatPictureSource(
  file: { path: string; workspaceId?: string },
  caller: ChatPictureFileCaller,
  maxBytes: number,
): Promise<Buffer | null> {
  const context: WorkspaceCallerContext = {
    agentId: caller.agentId,
    sessionKey: caller.sessionKey,
    sessionId: caller.sessionId,
    sandboxed: caller.sandboxed,
    runId: caller.runId,
  };
  if (caller.sandboxed === true || callerIsJailed(context) || !mayReadInThisTurn(caller)) {
    throw new ChatPictureError(NOT_IN_THIS_TURN);
  }
  const chosen = resolveToolWorkspaceId(file.workspaceId, context);
  if (!chosen.ok) {
    throw new ChatPictureError(OUTSIDE_THE_PLACES);
  }
  try {
    const { ref, workspaceId } = await resolveAccessibleRef(chosen.workspaceId, undefined, context, "use", file.path);
    // By the id of the workspace that was found, since a caller may name one by its slug.
    if (!isAllowedPlace(workspaceId, caller)) {
      throw new ChatPictureError(OUTSIDE_THE_PLACES);
    }
    const containedRead = { maxBytes, refuseLarger: true, enforcePhysicalContainment: true };
    return (await readWorkspaceFileBounded(ref, file.path, containedRead)).bytes;
  } catch (error) {
    if (error instanceof ChatPictureError) {
      throw error;
    }
    if (error instanceof Error && error.message === "workspace_file_too_large") {
      return null;
    }
    // In these words only: the error itself can name a place on this machine or another project's workspace.
    throw new ChatPictureError(
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
        ? "There is no such file in that workspace."
        : OUTSIDE_THE_PLACES,
    );
  }
}
