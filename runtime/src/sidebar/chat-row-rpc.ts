import { loadHarnessChatEntries, withChatHarness } from "../gateway/chat-harness.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { withholdsSessionTarget } from "../gateway/session-target-access.js";
import { formatForLog } from "../gateway/ws-log.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { withAgentCounts } from "./agent-count.js";
import { readSidebarChat } from "./chat-row.js";
import { ensurePrimaryOwnerAdoptedForClient, resolveSidebarOperatorId } from "./operator-participation.js";

export const sidebarChatRowHandlers: GatewayRequestHandlers = {
  // One chat's row as the chat list gives it, to refresh that row alone, or null when the list would not give it.
  // `participated` means what it means for `sidebar.chats.list`: the caller's own My chats.
  "sidebar.chats.get": async ({ params, respond, client }) => {
    const sessionKey = typeof params.sessionKey === "string" ? normalizeSessionKey(params.sessionKey) : "";
    const { participated } = params;
    if (!isWellFormedSessionKey(sessionKey) || (participated !== undefined && typeof participated !== "boolean")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "sidebar.chats.get requires a sessionKey; participated is a boolean"),
      );
      return;
    }
    try {
      let participatedByOperatorId: string | undefined;
      if (participated) {
        await ensurePrimaryOwnerAdoptedForClient(client);
        const operatorId = resolveSidebarOperatorId(client);
        if (operatorId === null) {
          // Software callers have no My chats, as in `sidebar.chats.list`.
          respond(true, { session: null });
          return;
        }
        participatedByOperatorId = operatorId;
      }
      const found = readSidebarChat({ sessionKey, participatedByOperatorId });
      const row = found ? withAgentCounts([found])[0] : null;
      const session =
        row && !withholdsSessionTarget(client)
          ? withChatHarness(row, row.sessionKey, loadHarnessChatEntries([row.sessionKey]))
          : row;
      respond(true, { session });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
