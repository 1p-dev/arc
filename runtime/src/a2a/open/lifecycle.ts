/**
 * Opening a sandboxed agent to anyone, which takes ONE step and no approval.
 *
 * THE RULING THIS IMPLEMENTS (operator, 2026-09-20): a sandboxed public share needs no approval, as it serves website chats and third-party systems. This module used to work another way: an agent PREPARED an open publication and a person
 * CONFIRMED it with one click.
 *
 * So a VISITOR is never asked for: the link admits anyone holding it, and
 * `createOpenPublication` is the whole of opening one. Since the sharing round
 * (private-repo/1p/plans/shared-documents/ D8, D13, Q23) a public link is a share of kind
 * `agent`, and opening one is the operator's act or an approved card's: an
 * agent's own `share create { kind: "agent" }` waits for the operator's card.
 * The operator is also TOLD through the notice. Eligibility is unchanged and is
 * still the thing that decides: `=== "sandboxed"`, asked here and again on
 * every request.
 *
 * THERE IS NO CONFIRM CLICK (operator, 2026-09-26). It survived for a while
 * behind an instance setting, `a2a.open.requireConfirmation`, which the root
 * config schema never let anybody set, so it was a second path only tests could
 * reach. It is gone, with its RPC.
 *
 * `pending` STAYS, AND MEANS "A LINK BEING OPENED". `createOpenPublication`
 * writes the row first and then mints the link (`mintOpenLink`), and the
 * `pending` in the mint's WHERE clause is what keeps two opens racing each other
 * from both succeeding. A crash between the two, or a row an instance left from
 * the days of the click, stays `pending`: it has no grant and no token and
 * admits nobody, the page shows the agent as not open, and the next open finds
 * the row and finishes it. No migration is needed for a state that heals itself.
 *
 * THE TOKEN IS DERIVED, NOT MINTED (private-repo/1p/plans/shared-documents/ Q12, lanes/fold.md
 * F12): a public link is a share of kind `agent`, and its token is the share
 * link's derivation over the share id and its generation, the instance link
 * secret keyed. Only its hash is stored. It leaves this module from the open
 * and from `rotateOpenPublicationToken`, and the share's owner, on a person's
 * own connection, can have it re-derived (`sharing/link.ts`); nothing else
 * ever carries it.
 *
 * WHO MAY OPEN IS THE SHARE ARM'S QUESTION (`share-arm.ts`, D8): a person's own
 * connection or an approved card. These functions take an already-authorised
 * call and own only the link: eligibility, the row, the grant and the token.
 */

import { randomUUID } from "node:crypto";
import { deriveShareToken, shareLinkDigest } from "../../sharing/link.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPublishedAgent } from "../store/types.js";
import { a2aOpenIneligibilityDetail, resolveA2aOpenEligibility } from "./eligibility.js";
import { appendA2aOpenedNotice } from "./notices.js";
import { a2aOpenCapsFromProposal, type A2aOpenSettingsRejection } from "./settings.js";
import { readA2aShareOwner } from "./share-owner.js";
import {
  createPendingA2aOpenPublication,
  getA2aOpenLinkGeneration,
  getA2aOpenPublication,
  markA2aOpenPublicationOpen,
  updateA2aOpenPublicationSettings,
} from "./store.js";
import { A2A_OPEN_GRANT_DIRECTION, type A2aOpenPublication } from "./types.js";
import { A2A_OPEN_GRANTEE_PEER_ID, a2aOpenUrl, type A2aOpenProposal } from "./types.js";

export type A2aOpenFailure =
  /** No such publication on this instance. */
  | "unknown_publication"
  /** A peer's publication. We do not host it, so we cannot open it. */
  | "not_local"
  /** The agent behind it does not answer `sandboxed`. */
  | "not_sandboxed"
  /** There is already a live open publication here. */
  | "already_open"
  /** There is no open publication here, or it is not in the state this needs. */
  | "not_open"
  /** A cap, an origin or the visitor notice was not something a person could type. */
  | "invalid_settings"
  /** No configured public URL, so there is no address to give anybody. */
  | "no_origin"
  | "identity_unavailable";

export type A2aOpenRefusal = {
  ok: false;
  reason: A2aOpenFailure;
  detail?: string;
  /** `invalid_settings` only: which setting, so a page can point at it. */
  field?: string;
};

function refuse(reason: A2aOpenFailure, extra?: Omit<A2aOpenRefusal, "ok" | "reason">): A2aOpenRefusal {
  return { ok: false, reason, ...extra };
}

function refuseSettings(rejection: A2aOpenSettingsRejection): A2aOpenRefusal {
  return refuse("invalid_settings", { field: rejection.field, detail: rejection.detail });
}

/**
 * One of OUR publications, and the agent behind it.
 *
 * Every open operation begins here, because every one of them is meaningless for
 * a publication this instance does not host: opening somebody else's agent would
 * make this instance a relay for a peer that never agreed to it, which is the
 * same refusal `publishLocalAgent` already gives for the same reason.
 */
export async function resolveLocalPublicationForOpen(
  publicationId: string,
  now?: () => number,
): Promise<{ ok: true; publication: A2aPublishedAgent } | A2aOpenRefusal> {
  const publication = getA2aPublishedAgent(publicationId);
  if (!publication) {
    return refuse("unknown_publication");
  }
  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return refuse("identity_unavailable", { detail: self.detail });
  }
  if (publication.hostPeerId !== self.peer.peerId) {
    return refuse("not_local");
  }
  return { ok: true, publication };
}

/** The eligibility question, in the shape the lifecycle refuses with. */
export function requireOpenEligibility(publication: A2aPublishedAgent): A2aOpenRefusal | null {
  const eligibility = resolveA2aOpenEligibility(publication.hostAgentId);
  if (eligibility.eligible) {
    return null;
  }
  return refuse("not_sandboxed", { detail: a2aOpenIneligibilityDetail(eligibility.principal) });
}

/** The address, and everything that had to exist for there to be one. */
export type A2aOpenLink = {
  open: A2aOpenPublication;
  grant: A2aGrant;
  /**
   * THE CREDENTIAL. Only its hash is stored; the share's owner can have it
   * re-derived on a person's own connection, and nothing else carries it.
   */
  token: string;
  /** The address to send somebody. It contains the token. */
  url: string;
};

/**
 * Mint the grant, mint the token, move the row to open, and tell the operator.
 *
 * Every one of these steps has a failure mode that was paid for once already:
 * the grant reuse, the write check and the notice before the address.
 *
 * The caller has already decided this publication may be opened: it resolved the
 * publication as local, asked the eligibility question, and checked the row is
 * `pending`. This does the irreversible half.
 */
async function mintOpenLink(input: {
  publicationId: string;
  origin: string;
  now?: () => number;
}): Promise<A2aOpenLink | A2aOpenRefusal> {
  // REUSE A LIVE OPEN GRANT RATHER THAN MINTING A SECOND.
  //
  // Two opens arriving together both pass the state check above, because there
  // are awaits between it and the insert and the gateway dispatches each request
  // on its own task. `createA2aGrant` is a bare INSERT under the partial unique
  // index, so the loser used to throw SQLITE_CONSTRAINT_UNIQUE out of the
  // handler and the operator saw a raw error for a double-click. It also makes
  // this self-healing: a crash between the insert and the state move used to
  // leave a live `@open` grant with nothing pointing at it, and every later
  // attempt threw on the index for ever with nothing to say why.
  const existingGrant = findLiveA2aGrant({
    direction: A2A_OPEN_GRANT_DIRECTION,
    granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
    publicationId: input.publicationId,
  });
  const grant =
    existingGrant ??
    (await createA2aGrant({
      direction: A2A_OPEN_GRANT_DIRECTION,
      granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
      publicationId: input.publicationId,
      state: "active",
      // No return origin, and nothing may ever write one: the column is set once
      // from an approved pairing, and there is no approved pairing here. A
      // visitor cannot be called back, pushed to, or given a webhook.
      returnOrigin: null,
      now: input.now,
    }));
  // THE TOKEN, DERIVED from the share and its generation (Q12, F12): the same
  // value the owner's page re-derives later, so it is never kept anywhere.
  const pending = getA2aOpenPublication(input.publicationId);
  const generation = getA2aOpenLinkGeneration(input.publicationId);
  const token = pending && generation !== null ? deriveShareToken(pending.shareId, generation) : null;
  const tokenHash = token ? shareLinkDigest(token) : null;
  if (!token || !tokenHash) {
    if (!existingGrant) {
      await revokeA2aGrant(grant.grantId, input.now ?? Date.now);
    }
    return refuse("identity_unavailable", { detail: "this instance's share link secret cannot be read" });
  }
  const open = await markA2aOpenPublicationOpen({
    publicationId: input.publicationId,
    grantId: grant.grantId,
    tokenHash,
    now: input.now,
  });
  if (!open) {
    // The row moved under us: a concurrent open won, or a close deleted it.
    // Take the grant back IF THIS CALL MINTED IT AND NOTHING POINTS AT IT, so
    // nothing is left live with nothing pointing at it. A grant we merely found
    // belongs to whoever opened it. And one we minted may be the one a
    // concurrent open FOUND and won with: two opens at once, this one inserting
    // the grant and the other reusing it and moving the row first. Revoking it
    // then killed the winner's live link while it reported success.
    const settled = getA2aOpenPublication(input.publicationId);
    if (!existingGrant && settled?.grantId !== grant.grantId) {
      await revokeA2aGrant(grant.grantId, input.now ?? Date.now);
    }
    return refuse("not_open", { detail: "the link changed while it was being opened" });
  }
  // THE OPERATOR IS TOLD, NOT ASKED. This is the moment they find out, so it
  // happens before the address is handed back rather than after: a caller that
  // fails between the two must not leave a live public link nobody was told
  // about. The notice never throws and never carries the address.
  await appendA2aOpenedNotice({ open, grantId: grant.grantId });
  return { open, grant, token, url: a2aOpenUrl({ origin: input.origin, token }) };
}

export type A2aOpenCreateResult = ({ ok: true; publication: A2aPublishedAgent } & A2aOpenLink) | A2aOpenRefusal;

/**
 * Open a sandboxed agent to anyone, in one call.
 *
 * The caller has already checked who is asking (the share arm, D8: a person's
 * own connection or an approved card; the 2026-09-20 ruling still governs the
 * visitor, who is admitted with no approval). What bounds the link itself is
 * the eligibility question -- only an agent whose local resource principal is
 * exactly `sandboxed` can be opened at all, and it is asked here, again on
 * every request, and again at the turn.
 *
 * Running it against a link that is already live or suspended is refused rather
 * than silently re-terming it: an agent quietly changing the terms of a public
 * link while nobody is looking is the one thing the confirmation card used to
 * stop, and `update` is the honest way to change them. A row left `pending` is
 * not a link, so it is finished here with the terms this call names.
 */
export async function createOpenPublication(input: {
  publicationId: string;
  proposal?: A2aOpenProposal;
  /**
   * The origin to build the address from. The caller resolves it.
   *
   * A caller that has no origin is refused before anything is written, at the
   * moment there would have been an address rather than after the link exists.
   */
  origin: string | null;
  now?: () => number;
}): Promise<A2aOpenCreateResult> {
  const resolved = await resolveLocalPublicationForOpen(input.publicationId, input.now);
  if (!resolved.ok) {
    return resolved;
  }
  const ineligible = requireOpenEligibility(resolved.publication);
  if (ineligible) {
    return ineligible;
  }
  const proposed = a2aOpenCapsFromProposal(input.proposal);
  if (!proposed.ok) {
    return refuseSettings(proposed.rejection);
  }

  const existing = getA2aOpenPublication(input.publicationId);
  if (existing && existing.state !== "pending") {
    return refuse("already_open", {
      detail: "this publication already has a public link; suspend, update or close it rather than opening a second",
    });
  }

  const origin = input.origin;
  if (!origin) {
    return refuse("no_origin", {
      detail:
        "this instance has no configured public URL (PLAYER_ONE_GATEWAY_PUBLIC_URL), so there is no address a visitor could reach",
    });
  }

  if (existing) {
    // A ROW LEFT `pending` IS NOT A LINK (see the header), and the page showed
    // this agent as not open. So its old terms are nobody's current choice:
    // this call's replace them whole, exactly as a fresh row would be written,
    // rather than an allowlist or a notice from an old proposal riding along
    // unseen.
    const updated = await updateA2aOpenPublicationSettings({
      publicationId: input.publicationId,
      patch: {
        ...proposed.caps,
        originAllowlist: proposed.patch.originAllowlist ?? [],
        visitorNotice: proposed.patch.visitorNotice ?? null,
        restoreWithheldTools: false,
      },
      now: input.now,
    });
    if (!updated) {
      return refuse("not_open", { detail: "the link went away while it was being opened" });
    }
  } else {
    const owner = readA2aShareOwner(origin);
    if (!owner.ok) {
      return refuse("identity_unavailable", { detail: owner.detail });
    }
    await createPendingA2aOpenPublication({
      publicationId: input.publicationId,
      // A public link is a share of kind `agent` (D13): its row, minted here.
      share: {
        shareId: randomUUID(),
        name: resolved.publication.displayName ?? resolved.publication.hostAgentId,
        agentId: resolved.publication.hostAgentId,
        ...owner.owner,
      },
      caps: proposed.caps,
      ...(proposed.patch.originAllowlist ? { originAllowlist: proposed.patch.originAllowlist } : {}),
      ...(typeof proposed.patch.visitorNotice === "string" ? { visitorNotice: proposed.patch.visitorNotice } : {}),
      now: input.now,
    });
  }

  const link = await mintOpenLink({
    publicationId: input.publicationId,
    origin,
    ...(input.now ? { now: input.now } : {}),
  });
  if ("ok" in link) {
    return link;
  }
  return { ok: true, publication: resolved.publication, ...link };
}
