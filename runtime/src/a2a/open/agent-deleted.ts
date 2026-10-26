/**
 * What deleting an agent does to the shares that name it (lanes/fold.md F13).
 *
 * A public link binds to its agent by NAME, so deleting the agent and
 * re-creating a sandboxed one under the same id would re-point a live public
 * address at a different agent, under a consent given for the one that is
 * gone. So the link is CLOSED, not suspended: its grant revoked and its share
 * row deleted, and re-opening is a fresh decision with a fresh address. The
 * invites into that agent's hosted chats end, keeping their rows, so their
 * links answer `join_revoked`. Every other share the agent held, files shares
 * owned and joined, goes to core's entry point, once: the two kinds above are
 * ended first, so core's sweep of live rows no longer sees them.
 */

import { emitSharesChanged } from "../../sharing/events.js";
import { onShareAgentDeleted } from "../../sharing/lifecycle.js";
import { listLiveA2aChatInviteIdsForAgent, revokeA2aChatInvite } from "../invites/store.js";
import { closeOpenPublicationsForAgent } from "./manage.js";

export type DeletedAgentShares = {
  /** The publications whose public links were closed. */
  publicLinks: string[];
  /** How many invites into the agent's hosted chats ended. */
  chatInvites: number;
  /** How many other shares core ended or left. */
  otherShares: number;
};

export async function closeSharesForDeletedAgent(
  agentId: string,
  now: number = Date.now(),
): Promise<DeletedAgentShares> {
  const publicLinks = await closeOpenPublicationsForAgent(agentId);
  const invites = listLiveA2aChatInviteIdsForAgent(agentId);
  for (const inviteId of invites) {
    await revokeA2aChatInvite(inviteId, now);
    emitSharesChanged({ shareId: inviteId });
  }
  const otherShares = await onShareAgentDeleted({ agentId }, now);
  return { publicLinks, chatInvites: invites.length, otherShares };
}

/** The deletion report's one line for this step. */
export function describeDeletedAgentShares(closed: DeletedAgentShares): string {
  const parts = [
    closed.publicLinks.length > 0 ? `${closed.publicLinks.length} public link(s) closed` : null,
    closed.chatInvites > 0 ? `${closed.chatInvites} chat invite(s) withdrawn` : null,
    closed.otherShares > 0 ? `${closed.otherShares} other share(s) ended or left` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(", ") : "no share named this agent";
}
