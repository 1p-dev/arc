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
 * A CHANGED PICTURE, AND ONLY A CHANGED ONE. The card names its picture's
 * version (`picture-version.ts`) and the kept copy remembers the version it
 * was (`avatar-store.ts`), so a refresh fetches the picture only when the two
 * differ, and a new picture replaces the copy under the same key. The next
 * exchange does the same for the picture alone: a reply names the agent's
 * picture version, and a different one is fetched once
 * (`peer-picture.ts`, `resolveA2aImportedAgentAvatar`).
 *
 * THE LOCAL COPY IS KEYED BY WHAT IT BELONGS TO. Before there is a pairing
 * there is no local agent id, and the person still has to see the face, so a
 * preview writes under a key derived from the share token's fingerprint and is
 * pruned by age. Once an agent is imported the copy belongs to the agent's
 * contact card and is keyed on the card (`imported-agent-picture.ts`), where
 * every reader finds an agent's picture (operator ruling, 2026-10-27).
 */

import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { normalizeA2aOrigin } from "../origin.js";
import { A2A_PAIRING_CODE_TTL_MS } from "../pairing-code.js";
import { parseA2aShareUrl, type A2aPeerTarget } from "../pairing/peer-client.js";
import { renameImportedAgentEntry } from "../pairing/register-imported.js";
import { a2aShareTokenFingerprint } from "../share-token.js";
import { getA2aGrant, listA2aImportedAgents } from "../store/grants.js";
import { getA2aPublishedAgent, upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import {
  a2aSharedAvatarPath,
  findA2aSharedAvatar,
  pendingA2aSharedAvatarKey,
  pruneA2aSharedAvatarPreviews,
  readA2aSharedAvatarVersion,
  removeA2aSharedAvatar,
  writeA2aSharedAvatar,
  type A2aSharedAvatarType,
} from "./avatar-store.js";
import { fetchA2aShareProfile } from "./fetch.js";
import { fileImportedAgentPicture, importedAgentPictureSlot } from "./imported-agent-picture.js";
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
export async function previewA2aShareLink(input: {
  url: string;
  /**
   * TRUE only when a PERSON is driving the connection that asked.
   *
   * `a2a.share.preview` grants nothing, so it is ordinary management and an
   * agent preparing a connection may call it -- which is exactly why the
   * private-network opening cannot be assumed here. A preview of a loopback
   * link works for the person on the Connections page and not for anything
   * else, and the caller is the only layer that can tell them apart.
   */
  personApprovedOrigin: boolean;
}): Promise<A2aSharePreviewResult> {
  const target = parseA2aShareUrl(input.url);
  if (!target) {
    return { ok: false, reason: "bad_url" };
  }
  // Housekeeping before the write, not on a timer: previews are written by
  // anybody who can paste a URL into the page, so the directory is bounded at
  // the moment it grows.
  await pruneA2aSharedAvatarPreviews({ olderThanMs: PREVIEW_TTL_MS });

  const key = pendingA2aSharedAvatarKey(a2aShareTokenFingerprint(target.shareToken));
  const fetched = await fetchA2aShareProfile(target, {
    personApprovedOrigin: input.personApprovedOrigin,
  });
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
  | {
      ok: true;
      publication: A2aPublishedAgent;
      card: A2aShareCard;
      /**
       * The picture, when the caller had nowhere to put it yet.
       *
       * A pairing registers the roster row from the REFRESHED publication, so
       * the words have to land before the registration and the picture cannot
       * -- there is no local agent id until the registration mints one. So a
       * caller with no `avatarKey` gets the bytes back and stores them itself
       * once it has the key, with the version the card named.
       */
      picture?: { bytes: Buffer; type: A2aSharedAvatarType; version?: string };
    }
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
  // THE PICTURE GOES ON THE AGENT'S CARD (`imported-agent-picture.ts`), under
  // the card's key, unless the operator chose one for it: then the peer's is
  // fetched for nothing and kept nowhere, and theirs stands.
  const slot = importedAgentPictureSlot(row.localAgentId);
  const avatarKey = slot && !slot.operatorChosen ? slot.key : null;
  const { result, faceChanged } = await refreshProfileOnto({ avatarKey, publication });
  const shown = slot ? fileImportedAgentPicture(slot) : undefined;
  const refreshed: A2aProfileRefreshResult =
    result.ok && !avatarKey
      ? {
          ok: true,
          publication: result.publication,
          card: { ...result.card, ...(shown ? { avatarPath: shown } : {}) },
        }
      : result;
  // THE ROW IS NOT THE ROSTER. The publication row above is what the
  // Connections page reads and what this refresh updated; the roster reads the
  // agent's contact card, and without this a refresh changed the face
  // everywhere and the NAME nowhere. That is the defect `register-imported.ts`
  // says this button exists to fix.
  //
  // Only on a card that actually arrived. An unreachable peer returns the card
  // the row already had, and renaming on that would let somebody else's box
  // being switched off rewrite what the operator approved.
  if (refreshed.ok && refreshed.card.fetched) {
    const { renamed } = await renameImportedAgentEntry({
      localAgentId: row.localAgentId,
      publication: refreshed.publication,
    });
    // A NEW FACE IS A ROSTER CHANGE TOO. The roster draws an imported agent's
    // picture from its card, and the `?v=` stamp on its path is what tells a
    // browser the file changed. A refresh that changed the picture and
    // kept the name has to say so as a rename does, or every open page goes on
    // asking for the old address. A rename has already said it, once.
    if (faceChanged && !renamed) {
      emitAgentsUpdated({ action: "a2a_import_refreshed", agentId: row.localAgentId });
    }
  }
  return refreshed;
}

/**
 * The same fetch, for a pairing that has not registered a roster row yet.
 *
 * THE ORDER IS THE POINT. `registerImportedAgent` writes the agent's config
 * entry from the publication it is handed, so the profile has to be on the row
 * BEFORE it runs or the roster shows the host's internal agent id as the
 * agent's name -- which is the one thing the operator's ruling says a share
 * must never do. The picture cannot land in the same step, because the local
 * agent id it is keyed on does not exist until that registration mints it, so
 * the bytes come back on the result and the caller stores them after.
 */
export async function importA2aShareProfileBeforeRegistration(input: {
  publication: A2aPublishedAgent;
}): Promise<A2aProfileRefreshResult> {
  return (await refreshProfileOnto({ avatarKey: null, publication: input.publication })).result;
}

/**
 * `faceChanged` is true when the copy under `avatarKey` was replaced or taken
 * away, which is what moves the face every surface draws. Said by the writes
 * this makes rather than read back off the file's stamp, which has a
 * millisecond's grain and would miss a second write inside the first one's.
 */
async function refreshProfileOnto(params: {
  /** Where the picture belongs, or null when the caller will store it itself. */
  avatarKey: string | null;
  publication: A2aPublishedAgent;
}): Promise<{ result: A2aProfileRefreshResult; faceChanged: boolean }> {
  const { publication } = params;
  // Through the one owner of the spelling (`../origin.ts`), never a second parse.
  const origin = normalizeA2aOrigin(publication.cardUrl);
  if (!publication.shareToken || !origin) {
    return { result: { ok: false, reason: "no_share_token" }, faceChanged: false };
  }
  // A PERSON APPROVED THIS ORIGIN, and more firmly than a paste: it is on the
  // publication because two people read a ten-character code to each other over
  // it. So a literal loopback or private address is reachable here, which is
  // what lets two instances on one box refresh each other's cards. A stored
  // NAME that has since moved to a private address is still refused.
  // The version of the copy already kept, so an unchanged picture is not fetched.
  const kept = params.avatarKey ? findA2aSharedAvatar(params.avatarKey) : null;
  const knownPictureVersion = params.avatarKey && kept ? readA2aSharedAvatarVersion(params.avatarKey) : null;
  const fetched = await fetchA2aShareProfile(
    { origin, shareToken: publication.shareToken },
    { personApprovedOrigin: true, knownPictureVersion },
  );
  if (!fetched.ok) {
    return {
      result: {
        ok: true,
        publication,
        card: {
          displayName: publication.displayName ?? neutralA2aShareCard().displayName,
          ...(publication.description ? { description: publication.description } : {}),
          fetched: false,
        },
      },
      faceChanged: false,
    };
  }
  const { card, picture, pictureUnchanged } = fetched.profile;
  const stored =
    picture && params.avatarKey
      ? await writeA2aSharedAvatar({
          key: params.avatarKey,
          bytes: picture.bytes,
          type: picture.type,
          ...(card.pictureVersion ? { version: card.pictureVersion } : {}),
        })
      : pictureUnchanged && params.avatarKey
        ? findA2aSharedAvatar(params.avatarKey)
        : null;
  if (!card.picture && params.avatarKey) {
    // The other side took its picture down. Ours goes with it rather than
    // sitting there as a face its operator has withdrawn. Only when the CARD
    // says so: a picture that failed to arrive keeps the one already here,
    // like any other failed refresh.
    await removeA2aSharedAvatar(params.avatarKey);
  }
  // Written, or a copy that was here taken away. An unchanged picture is neither.
  const faceChanged = params.avatarKey !== null && (Boolean(picture) || (!card.picture && kept !== null));
  const updated = await upsertA2aPublishedAgent({
    hostPeerId: publication.hostPeerId,
    hostAgentId: publication.hostAgentId,
    ...(publication.cardUrl ? { cardUrl: publication.cardUrl } : {}),
    displayName: card.displayName,
    description: card.description ?? "",
    shareToken: publication.shareToken,
  });
  return {
    result: {
      ok: true,
      publication: updated,
      ...(picture && !params.avatarKey
        ? { picture: { ...picture, ...(card.pictureVersion ? { version: card.pictureVersion } : {}) } }
        : {}),
      card: {
        displayName: card.displayName,
        ...(card.description ? { description: card.description } : {}),
        ...(stored && params.avatarKey ? { avatarPath: a2aSharedAvatarPath(params.avatarKey, stored.modifiedMs) } : {}),
        fetched: true,
      },
    },
    faceChanged,
  };
}
