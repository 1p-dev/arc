import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { getJobIdForSession } from "../jobs/store/jobs.js";
import { resolveRootSessionKey } from "../sessions/root-session-key.js";
import { isAcpSessionKey, isSubagentSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { PASSTHROUGH_OPERATOR_SCOPE } from "./policy/system-agents.js";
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
 *   - its team root (`resolveRootSessionKey`) is a chat the browser chat
 *     surface minted (`agent:<id>:aa:<id>`, `PASSTHROUGH_OPERATOR_SCOPE`), not
 *     a helper itself and not one a coding harness started (`startedBy`). That
 *     is where the operator reads cards, and where that chat's own turns
 *     already raise theirs. It keeps out every chat nobody is in front of: a
 *     scheduled or flow run, a webhook's chat, the main session a heartbeat or
 *     a cron wake runs in, an API caller's chat (`openai:<uuid>`,
 *     `openresponses-user:<name>`), which runs as the owner and so carries
 *     `ownerAuthority`, and a channel conversation. `ownerAuthority` itself is
 *     no test: it is minted by the API's shared token too, and only after a
 *     chat's first turn ends, while the teammate that turn starts is already
 *     running;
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
    if (!isWebChatSessionKey(root)) {
      return undefined;
    }
    const rootEntry = readSessionEntry(root);
    if (!rootEntry || leadKeyOf(rootEntry) || rootEntry.startedBy?.trim()) {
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

/** A chat the browser chat surface minted: `agent:<id>:aa:<id>`. */
function isWebChatSessionKey(sessionKey: string): boolean {
  const [scope, id] = parseAgentSessionKey(sessionKey)?.rest.split(":") ?? [];
  return scope === PASSTHROUGH_OPERATOR_SCOPE && Boolean(id);
}

function readSessionEntry(sessionKey: string) {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  return resolveSessionEntryByKey(storePath, sessionKey)?.entry;
}
