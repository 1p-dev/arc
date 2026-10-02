import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { getJobIdForSession } from "../jobs/store/jobs.js";
import { resolveRootSessionKey } from "../sessions/root-session-key.js";
import { isAcpSessionKey, isSubagentSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { deriveChatKind } from "../sessions/session-kind.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { isTeamChatTarget } from "./team-chat/thread-store.js";
import { resolveOperatorDeviceDenial, type OperatorDeviceTurn } from "./tools/policy/operator-devices.js";

/**
 * The operator's chat a teammate's approval card is raised in, when the
 * teammate's own run has nobody to ask.
 *
 * A teammate (a chat `teammate action=start` created) runs its turns through
 * the agent RPC as a spawned child, so its run is unattended and an approval
 * gate refuses with "nobody to ask" (`bash-tools.exec-host-shared.ts`). When
 * the operator's own chat started the conversation, the operator IS somebody
 * to ask: they are in that chat. So the card is raised there instead, the
 * teammate's command waits on it exactly as a chat turn's would, and the
 * answer (and an Always) belongs to the teammate's agent, whose command it is.
 *
 * Every condition below is a fact the turn cannot talk its way out of, and any
 * that does not hold, or a store that will not read, leaves the run refused as
 * before:
 *
 *   - the run is a helper chat with a lead (`spawnedBy`), and a team chat
 *     delivers to it: a teammate, not a subagent, an ACP child or a job
 *     worker, whose behaviour this does not change;
 *   - its team root (`resolveRootSessionKey`) is an ordinary chat, not a
 *     scheduled run, a flow run or an API chat (`deriveChatKind`), and not a
 *     helper itself;
 *   - the operator has driven a turn in that chat (`SessionEntry.ownerAuthority`,
 *     minted only by an admin connection or the owner's own channel identity,
 *     never by a remote peer), which is what keeps a webhook's or a cron run's
 *     chat out: nobody is in front of those;
 *   - and the teammate's turn may reach the operator's own devices
 *     (`resolveOperatorDeviceDenial`): a chat hosted for somebody on another
 *     instance or a public link, its helpers, a sandboxed agent, and work a
 *     stranger's turn passed on are all refused there, so none of them can put
 *     a question in front of the operator that they could not before.
 */
export function resolveExecApprovalLeadChat(turn: OperatorDeviceTurn | undefined): string | undefined {
  const sessionKey = turn?.sessionKey?.trim();
  const lead = turn?.spawnedBy?.trim();
  if (!turn || !sessionKey || !lead || !isSubagentSessionKey(sessionKey)) {
    return undefined;
  }
  try {
    if (getJobIdForSession(sessionKey)) {
      return undefined;
    }
    if (!isTeamChatTarget(sessionKey)) {
      return undefined;
    }
    const root = resolveRootSessionKey(sessionKey);
    if (!root || root === sessionKey || isSubagentSessionKey(root) || isAcpSessionKey(root)) {
      return undefined;
    }
    if (deriveChatKind(root) !== "chat") {
      return undefined;
    }
    const rootEntry = readSessionEntry(root);
    if (!rootEntry || leadKeyOf(rootEntry) || rootEntry.ownerAuthority !== true) {
      return undefined;
    }
    if (resolveOperatorDeviceDenial(turn) !== undefined) {
      return undefined;
    }
    return root;
  } catch {
    return undefined;
  }
}

function readSessionEntry(sessionKey: string) {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  return resolveSessionEntryByKey(storePath, sessionKey)?.entry;
}
