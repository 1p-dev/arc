import type { loadSessionEntry } from "../../gateway/session-utils.js";
import { resolveLineageChain, type LineageEntryReader } from "../../sessions/session-lineage.js";
import { isInSameTree, isSessionAncestor } from "../../sessions/session-subtree.js";

export const API_TURN_TEAM_CHAT_TREE_REFUSAL =
  "Team chat on an API turn is restricted to the sender's own session tree.";

/**
 * Whether `targetSessionKey` sits inside the requester's own session tree for
 * an `"api"` turn (T-b491e53fd0ad / D-1126):
 * - Target row must positively carry `messageOrigin === "api"` (and never
 *   `ownerAuthority: true`). Spawns from `"api"` turns are stamped
 *   `messageOrigin: "api"` by `subagent-spawn`, `acp-spawn`, and
 *   `createTeamChatSession`, so an `"api"` turn that entered an operator
 *   session (pre-#1151) cannot reach unstamped legacy/dashboard children or
 *   `cron`/`hook`/`contact`/`operator` children.
 * - Any proven descendant below `requesterSessionKey` meeting that stamp.
 * - Another session in the same tree (e.g. a spawned child replying back up to
 *   its software root, or messaging a sibling) only when the tree's proven root
 *   itself carries `messageOrigin === "api"`. This prevents an `"api"` turn that
 *   entered an operator-tree child from climbing up to `agent:main:main` or
 *   pivoting to sibling operator sessions.
 */
export function isWithinApiTurnSessionTree(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  loadSessionEntry: typeof loadSessionEntry;
}): boolean {
  const readEntry = (key: string) => {
    try {
      return params.loadSessionEntry(key).entry;
    } catch {
      return undefined;
    }
  };
  const read: LineageEntryReader = (key) => readEntry(key);
  const targetEntry = readEntry(params.targetSessionKey);
  if (targetEntry?.messageOrigin !== "api" || targetEntry?.ownerAuthority === true) {
    return false;
  }
  if (isSessionAncestor({ ancestorKey: params.requesterSessionKey, sessionKey: params.targetSessionKey, read })) {
    return true;
  }
  if (isInSameTree({ aKey: params.requesterSessionKey, bKey: params.targetSessionKey, read })) {
    const lineage = resolveLineageChain({
      sessionKey: params.requesterSessionKey,
      read,
      trustStamps: false,
    });
    if (lineage.proven) {
      const rootEntry = readEntry(lineage.rootKey);
      if (rootEntry?.messageOrigin === "api") {
        return true;
      }
    }
  }
  return false;
}
