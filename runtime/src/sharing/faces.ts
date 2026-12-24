/**
 * Roster members' faces (D25, finding 14): fetched from the member's roster
 * address through the A2A picture pipeline (guard, cap, sniff, re-encode) into
 * the local avatar cache, served under the local URL `shares.list` returns.
 * Only for approved members: an ask fetches nothing (finding 14).
 *
 * The face takes the share destination, as every share call does
 * (`outbound-destination.ts`): a person approved the member's roster address,
 * and two instances behind one router reach each other by a public name that
 * resolves to the LAN. Under pairing's literal-only rule the calls reached the
 * member and its face never loaded (private-repo/1p/plans/shared-documents/details/build-log.md,
 * "### live-fixes", Left).
 */

import { findA2aSharedAvatarPath } from "../a2a/profile/avatar-store.js";
import { fetchA2aPicture } from "../a2a/profile/fetch.js";
import {
  a2aPeerAuthorAvatarKey,
  isA2aPeerAuthorAvatarKey,
  resolveA2aPeerAuthorAvatar,
  type A2aPeerPictureDeps,
} from "../a2a/profile/peer-picture.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readShareGuardStubsForTests } from "./client.js";
import { shareOutboundDestination } from "./outbound-destination.js";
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
    await deps.resolve(
      {
        peerId,
        returnOrigin: member.address,
        avatarPath,
        ...(member.profile.avatarVersion ? { avatarVersion: member.profile.avatarVersion } : {}),
        destinationFor: shareOutboundDestination,
      },
      facePictureDeps(),
    );
    await setRosterAvatarKey(share.localId, member.participantId, a2aPeerAuthorAvatarKey(peerId, avatarPath));
  } catch (error) {
    log.info(`evt=share-face-failed share=${share.shareId}: ${String(error)}`);
  }
}

/** The picture fetch, with a test's DNS and socket under the real guard when the share client has them. */
function facePictureDeps(): A2aPeerPictureDeps {
  const stubs = readShareGuardStubsForTests();
  return stubs ? { fetchPicture: (call) => fetchA2aPicture({ ...call, ...stubs }) } : {};
}

/**
 * The local URL of a member's face, or null before one is kept. A roster row
 * may come from a backup, so only a peer's key is read: any other names a
 * picture that is not this member's.
 */
export function shareMemberAvatarUrl(member: Pick<ShareRosterMember, "avatarKey">): string | null {
  const key = member.avatarKey;
  return key && isA2aPeerAuthorAvatarKey(key) ? findA2aSharedAvatarPath(key) : null;
}
