/**
 * Roster members' faces (D25, finding 14): fetched from the member's roster
 * address through the A2A picture pipeline (guard, cap, sniff, re-encode) into
 * the local avatar cache, served under the local URL `shares.list` returns.
 * Only for approved members: an ask fetches nothing (finding 14).
 */

import { findA2aSharedAvatarPath } from "../a2a/profile/avatar-store.js";
import { a2aPeerAuthorAvatarKey, resolveA2aPeerAuthorAvatar } from "../a2a/profile/peer-picture.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sharePeerId } from "./paths.js";
import { setRosterAvatarKey } from "./store-roster.js";
import type { ShareRosterMember } from "./store-rows.js";

const log = createSubsystemLogger("sharing");

export type ShareFaceDeps = {
  resolve: typeof resolveA2aPeerAuthorAvatar;
};

/** Fetch one approved member's face and remember its key. Best effort. */
export async function fetchShareMemberFace(
  share: { localId: string; shareId: string },
  member: Pick<ShareRosterMember, "participantId" | "address" | "profile" | "isSelf">,
  deps: ShareFaceDeps = { resolve: resolveA2aPeerAuthorAvatar },
): Promise<void> {
  const avatarPath = member.profile.avatarPath;
  if (member.isSelf || !avatarPath) {
    return;
  }
  const peerId = sharePeerId(share.shareId, member.participantId);
  try {
    await deps.resolve({
      peerId,
      returnOrigin: member.address,
      avatarPath,
      ...(member.profile.avatarVersion ? { avatarVersion: member.profile.avatarVersion } : {}),
    });
    await setRosterAvatarKey(share.localId, member.participantId, a2aPeerAuthorAvatarKey(peerId, avatarPath));
  } catch (error) {
    log.info(`evt=share-face-failed share=${share.shareId}: ${String(error)}`);
  }
}

/** The local URL of a member's face, or null before one is kept. */
export function shareMemberAvatarUrl(member: Pick<ShareRosterMember, "avatarKey">): string | null {
  return member.avatarKey ? findA2aSharedAvatarPath(member.avatarKey) : null;
}
