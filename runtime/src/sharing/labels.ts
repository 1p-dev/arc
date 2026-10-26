/**
 * How a share member is named wherever the agent or the person reads it: the
 * foreign-agent label the operator ruled for every arrival from a member
 * (LOG.md, 2026-10-26; security review finding 5).
 *
 * One name, `<agent> (<person>, <installation>)`, bounded to the display-name
 * cap, and one provenance carrying it, so the steer header, the appended row's
 * provider copy, core's notices, the `[Shared]` block and files-and-wake's
 * announcement and wake text all print the same `[remote agent "..."]` marker.
 */

import { A2A_DISPLAY_NAME_MAX_CHARS } from "../a2a/peer-text.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { buildRemoteAuthorModelMarker, type TeamChatRemoteAuthor } from "../sessions/remote-author.js";
import { sharePeerId } from "./paths.js";
import { SHARE_INPUT_CHANNEL, type ShareAgentFacts, type ShareProfile } from "./types.js";

export type ShareMemberNaming = { participantId: string; profile: ShareProfile; agent: ShareAgentFacts };

function bounded(text: string): string {
  const points = Array.from(text);
  return points.length > A2A_DISPLAY_NAME_MAX_CHARS ? points.slice(0, A2A_DISPLAY_NAME_MAX_CHARS).join("") : text;
}

/** `<agent> (<person>, <installation>)`, dropping what is empty. */
export function shareMemberAuthorName(member: Pick<ShareMemberNaming, "profile" | "agent">): string {
  const agent = member.agent.name.trim();
  const person = member.profile.displayName.trim();
  const installation = member.profile.installation.trim();
  const who = [person, installation].filter(Boolean).join(", ");
  if (!agent) {
    return bounded(who || "a member");
  }
  return bounded(who ? `${agent} (${who})` : agent);
}

/** The remote author a member's words and wakes carry. */
export function shareMemberRemoteAuthor(
  shareId: string,
  member: ShareMemberNaming,
  avatarRef?: string,
): TeamChatRemoteAuthor {
  return {
    kind: "agent",
    displayName: shareMemberAuthorName(member),
    peerId: sharePeerId(shareId, member.participantId),
    ...(avatarRef ? { avatarRef } : {}),
  };
}

/** The provenance of a member's words: a `remote_peer` on the share channel (D10). */
export function shareMemberProvenance(shareId: string, member: ShareMemberNaming, avatarRef?: string): InputProvenance {
  return {
    kind: "remote_peer",
    sourceChannel: SHARE_INPUT_CHANNEL,
    sourceTool: SHARE_INPUT_CHANNEL,
    continuationId: `share:${shareId}`,
    remoteAuthor: shareMemberRemoteAuthor(shareId, member, avatarRef),
  };
}

/** `[remote agent "<agent> (<person>, <installation>)"]`: the label every model copy carries. */
export function shareMemberModelMarker(shareId: string, member: ShareMemberNaming): string {
  return buildRemoteAuthorModelMarker(shareMemberRemoteAuthor(shareId, member));
}
