import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { formatForLog } from "../gateway/ws-log.js";
import { ensurePrimaryOwnerAdoptedForClient, resolveSidebarOperatorId } from "./operator-participation.js";
import { EMPTY_UNREAD_SUMMARY, readSidebarUnreadSummary } from "./unread-summary.js";

/** A name to narrow by: undefined when none was given, null when it cannot be read. */
function optionalName(value: unknown): string | null | undefined {
  return value === undefined ? undefined : (typeof value === "string" && value.trim()) || null;
}

/**
 * `projectId` and `agentId` are optional and only ever narrow. An app's
 * connection is held to its project by the gate, which puts that project in
 * this parameter, so a value that cannot be read is refused rather than taken
 * as "every project", and an agent's likewise.
 */
export const sidebarUnreadHandlers: GatewayRequestHandlers = {
  // How many of the person's own chats hold something unread, in all and per project.
  // A page gathers the events that can change it into one read, never one read per event.
  "sidebar.chats.unread_summary": async ({ params, respond, client }) => {
    const projectId = optionalName(params.projectId);
    const agentId = optionalName(params.agentId);
    if (projectId === null || agentId === null) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "sidebar.chats.unread_summary cannot read that projectId or agentId"),
      );
      return;
    }
    try {
      await ensurePrimaryOwnerAdoptedForClient(client);
      const operatorId = resolveSidebarOperatorId(client);
      // Software callers have no chats of their own and never see a person's, as in `sidebar.chats.list`.
      respond(
        true,
        operatorId === null ? EMPTY_UNREAD_SUMMARY : readSidebarUnreadSummary({ operatorId, projectId, agentId }),
      );
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
