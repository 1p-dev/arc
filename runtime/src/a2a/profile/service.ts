/**
 * The two things the rest of the runtime does with a share profile: look at one
 * before asking for access, and refresh the one it already has.
 *
 * WHEN A PROFILE IS FETCHED, AND WHEN IT IS NOT. On an explicit preview (a
 * person has pasted a link and is deciding), and on a fresh pairing (the
 * person has just confirmed the code and an agent is arriving), and on an
 * explicit refresh. NOT on a timer, not on a reconnect, not on every render.
 * The operator's ruling is that the picture is imported and kept; a background
 * refresh would make somebody else's host a thing this instance calls on its
 * own schedule, and it would let a picture change after the person who approved
 * it stopped looking.
 *
 * `refreshImportedA2aProfile` is the function section 04's refresh button
 * calls. It is exposed rather than wired to an RPC here on purpose: 04 owns the
 * button, the RPC and what the page does while it spins.
 *
 * THE LOCAL COPY IS KEYED BY WHAT IT BELONGS TO. Before there is a pairing
 * there is no local agent id, and the person still has to see the face, so a
 * preview writes under a key derived from the share token's fingerprint and is
 * pruned by age. Once an agent is imported the copy belongs to the roster row
 * and is keyed on its local id, which is also what makes
 * `gateway/session-utils.ts` able to find it with one stat and no database.
 */

import { normalizeA2aOrigin } from "../origin.js";
import { A2A_PAIRING_CODE_TTL_MS } from "../pairing-code.js";
import { parseA2aShareUrl, type A2aPeerTarget } from "../pairing/peer-client.js";
import { a2aShareTokenFingerprint } from "../share-token.js";
import { getA2aImportedAgentByGrant, listA2aImportedAgents } from "../store/grants.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent, upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import {
  a2aSharedAvatarPath,
  pendingA2aSharedAvatarKey,
  pruneA2aSharedAvatarPreviews,
  removeA2aSharedAvatar,
  writeA2aSharedAvatar,
} from "./avatar-store.js";
import { fetchA2aShareProfile } from "./fetch.js";
import { neutralA2aShareCard, type A2aShareCard } from "./share-profile.js";

/** How long a preview for a link nobody paired with is kept. */
const PREVIEW_TTL_MS = A2A_PAIRING_CODE_TTL_MS;

export type A2aSharePreviewResult =
  | { ok: true; target: A2aPeerTarget; card: A2aShareCard }
  | { ok: false; reason: "bad_url" };

/**
 * Look at the card behind a pasted link, before asking for anything.
 *
 * A LINK THAT CANNOT BE PREVIEWED IS STILL A LINK. Every fetch failure ends in
 * the neutral card with `fetched: false`, and the page shows it and still
 * offers "ask for access": refusing to let somebody ask because a preview
 * timed out would turn a slow network into a broken product. `bad_url` is the
 * one refusal, and it is about the string in the box rather than about the
 * other instance.
 */
export async function previewA2aShareLink(input: { url: string }): Promise<A2aSharePreviewResult> {
  const target = parseA2aShareUrl(input.url);
  if (!target) {
    return { ok: false, reason: "bad_url" };
  }
  // Housekeeping before the write, not on a timer: previews are written by
  // anybody who can paste a URL into the page, so the directory is bounded at
  // the moment it grows.
  await pruneA2aSharedAvatarPreviews({ olderThanMs: PREVIEW_TTL_MS });

  const key = pendingA2aSharedAvatarKey(a2aShareTokenFingerprint(target.shareToken));
  const fetched = await fetchA2aShareProfile(target);
  if (!fetched.ok) {
    await removeA2aSharedAvatar(key);
    return { ok: true, target, card: neutralA2aShareCard({ fetched: false }) };
  }
  const { card, picture } = fetched.profile;
  const stored = picture ? await writeA2aSharedAvatar({ key, bytes: picture.bytes, type: picture.type }) : null;
  if (!picture) {
    await removeA2aSharedAvatar(key);
  }
  return {
    ok: true,
    target,
    card: {
      displayName: card.displayName,
      ...(card.description ? { description: card.description } : {}),
      ...(stored ? { avatarPath: a2aSharedAvatarPath(key, stored.modifiedMs) } : {}),
      fetched: true,
    },
  };
}

export type A2aProfileRefreshResult =
  | { ok: true; localAgentId: string; publication: A2aPublishedAgent; card: A2aShareCard }
  | { ok: false; reason: "not_imported" | "unknown_publication" | "no_share_token" };

/**
 * Re-read the profile behind an imported agent, and keep what comes back.
 *
 * THE ONE PLACE THE STORED PROFILE CHANGES for an agent this instance has
 * imported. It runs on a fresh pairing (from `claimOutgoingPairingRequest`) and
 * on section 04's explicit refresh, and nowhere else.
 *
 * A FAILED REFRESH KEEPS WHAT IS THERE. The name, description and picture on
 * the row were vouched for by a pairing two people completed out loud; throwing
 * them away because a fetch timed out would degrade an approved connection over
 * a network blip. The result says `fetched: false` so a caller can tell the
 * operator the refresh did not reach them.
 */
export async function refreshImportedA2aProfile(input: { localAgentId: string }): Promise<A2aProfileRefreshResult> {
  const row = listA2aImportedAgents().find((imported) => imported.localAgentId === input.localAgentId);
  if (!row) {
    return { ok: false, reason: "not_imported" };
  }
  const grant = getA2aGrant(row.grantId);
  const publication = grant ? getA2aPublishedAgent(grant.publicationId) : null;
  if (!publication) {
    return { ok: false, reason: "unknown_publication" };
  }
  return await refreshProfileOnto({ localAgentId: row.localAgentId, publication });
}

/**
 * The same refresh, for a caller that already holds the grant and publication.
 *
 * `claimOutgoingPairingRequest` is that caller: it has just created the grant
 * and registered the roster row, and asking the store to find them again by id
 * would be a second read of something it is holding.
 */
export async function refreshA2aProfileForGrant(input: {
  grantId: string;
  publication: A2aPublishedAgent;
}): Promise<A2aProfileRefreshResult> {
  const imported = getA2aImportedAgentByGrant(input.grantId);
  if (!imported) {
    return { ok: false, reason: "not_imported" };
  }
  return await refreshProfileOnto({ localAgentId: imported.localAgentId, publication: input.publication });
}

async function refreshProfileOnto(params: {
  localAgentId: string;
  publication: A2aPublishedAgent;
}): Promise<A2aProfileRefreshResult> {
  const { publication } = params;
  // Through the one owner of the spelling (`../origin.ts`), never a second parse.
  const origin = normalizeA2aOrigin(publication.cardUrl);
  if (!publication.shareToken || !origin) {
    return { ok: false, reason: "no_share_token" };
  }
  const fetched = await fetchA2aShareProfile({ origin, shareToken: publication.shareToken });
  if (!fetched.ok) {
    return {
      ok: true,
      localAgentId: params.localAgentId,
      publication,
      card: {
        displayName: publication.displayName ?? neutralA2aShareCard().displayName,
        ...(publication.description ? { description: publication.description } : {}),
        fetched: false,
      },
    };
  }
  const { card, picture } = fetched.profile;
  const stored = picture
    ? await writeA2aSharedAvatar({ key: params.localAgentId, bytes: picture.bytes, type: picture.type })
    : null;
  if (!picture) {
    // The other side took its picture down. Ours goes with it rather than
    // sitting there as a face its operator has withdrawn.
    await removeA2aSharedAvatar(params.localAgentId);
  }
  const updated = await upsertA2aPublishedAgent({
    hostPeerId: publication.hostPeerId,
    hostAgentId: publication.hostAgentId,
    ...(publication.cardUrl ? { cardUrl: publication.cardUrl } : {}),
    displayName: card.displayName,
    description: card.description ?? "",
    shareToken: publication.shareToken,
  });
  return {
    ok: true,
    localAgentId: params.localAgentId,
    publication: updated,
    card: {
      displayName: card.displayName,
      ...(card.description ? { description: card.description } : {}),
      ...(stored ? { avatarPath: a2aSharedAvatarPath(params.localAgentId, stored.modifiedMs) } : {}),
      fetched: true,
    },
  };
}
