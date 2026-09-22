/**
 * Opening a sandboxed agent to anyone, which takes ONE step and no approval.
 *
 * THE RULING THIS IMPLEMENTS (operator, 2026-09-20): a sandboxed public share needs no approval, as it serves website chats and third-party systems. This module used to work another way: an agent PREPARED an open publication and a person
 * CONFIRMED it with one click.
 *
 * So `createOpenPublication` is the whole of it. A sandboxed agent's operator
 * gets a working address out of one call, the agent hands it to them or puts it
 * on the website, and the operator is TOLD through the notice rather than asked
 * through a card. Eligibility is unchanged and is still the thing that decides:
 * `=== "sandboxed"`, asked here and again on every request.
 *
 * THE CLICK SURVIVES BEHIND ONE INSTANCE SETTING. With
 * `a2a.open.requireConfirmation` on (`confirmation.ts`, default off), this
 * creates the `pending` row it used to and `confirmOpenPublication` below is the
 * person's click, human-only on the gateway path and refused to an agent caller
 * here, behaving exactly as it was built. Both paths mint the link through
 * `mintOpenLink`, so there is one owner of "a grant, a token and the state move"
 * rather than two that can drift.
 *
 * WHAT THE AUTHORISERS HERE ARE WORTH, because the comment used to claim a
 * third layer that does not exist: `callerFor` in the gateway handlers returns
 * `{kind: "human"}` unconditionally, so `authorizeA2aPairingConfirmation` is
 * satisfied by construction for every gateway-dispatched call and only the
 * client-mode gate stands between a caller and the confirm. It is a real
 * boundary on the in-process tool path and a scope check on the gateway path.
 *
 * THE TOKEN LEAVES THIS MODULE EXACTLY ONCE PER LINK, from whichever of the two
 * entry points opened it, and once more from `rotateOpenPublicationToken` next
 * door. Only its hash is stored, so an operator who loses the address rotates
 * rather than reads it back. That is the same trade section 01 makes for a
 * pairing code, taken for a credential that is strictly stronger.
 */

import {
  authorizeA2aPairingConfirmation,
  authorizeA2aPairingManagement,
  type A2aPairingCaller,
} from "../pairing/authz.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPublishedAgent } from "../store/types.js";
import { resolveA2aOpenRequiresConfirmation } from "./confirmation.js";
import { a2aOpenIneligibilityDetail, resolveA2aOpenEligibility } from "./eligibility.js";
import { appendA2aOpenedNotice } from "./notices.js";
import { a2aOpenCapsFromProposal, validateA2aOpenSettings, type A2aOpenSettingsRejection } from "./settings.js";
import {
  createPendingA2aOpenPublication,
  getA2aOpenPublication,
  markA2aOpenPublicationOpen,
  updateA2aOpenPublicationSettings,
} from "./store.js";
import { mintA2aOpenToken } from "./token.js";
import { A2A_OPEN_GRANT_DIRECTION, type A2aOpenPublication } from "./types.js";
import { A2A_OPEN_GRANTEE_PEER_ID, a2aOpenUrl, type A2aOpenProposal, type A2aOpenSettingsPatch } from "./types.js";

export type A2aOpenFailure =
  /** A person without the pairing scope. */
  | "missing_scope"
  /** An agent asked for what only a person may do. */
  | "human_confirmation_required"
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
  scope?: string;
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
   * THE CREDENTIAL, RETURNED ONCE AND NEVER AGAIN.
   *
   * Only its hash is stored. A caller that does not show this to the person in
   * front of it, or put it where it was going, has lost the link, and the
   * answer to that is `rotate`.
   */
  token: string;
  /** The address to send somebody. It contains the token. */
  url: string;
};

/**
 * Mint the grant, mint the token, move the row to open, and tell the operator.
 *
 * ONE OWNER FOR ALL FOUR, because there are now two ways in -- the one-step open
 * and the confirm click behind the instance setting -- and every one of these
 * steps has a failure mode that was paid for once already. Two copies would
 * have to keep the grant reuse, the write check and the notice in step for ever.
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
  const minted = mintA2aOpenToken();
  const open = await markA2aOpenPublicationOpen({
    publicationId: input.publicationId,
    grantId: grant.grantId,
    tokenHash: minted.tokenHash,
    now: input.now,
  });
  if (!open) {
    // The row moved under us: a concurrent open won, or a close deleted it.
    // Take the grant back IF THIS CALL MINTED IT, so nothing is left live with
    // nothing pointing at it. A grant we merely found belongs to whoever opened
    // it and must not be revoked on their behalf.
    if (!existingGrant) {
      await revokeA2aGrant(grant.grantId, input.now ?? Date.now);
    }
    return refuse("not_open", { detail: "the link changed while it was being opened" });
  }
  // THE OPERATOR IS TOLD, NOT ASKED. This is the moment they find out, so it
  // happens before the address is handed back rather than after: a caller that
  // fails between the two must not leave a live public link nobody was told
  // about. The notice never throws and never carries the address.
  await appendA2aOpenedNotice({ open, grantId: grant.grantId });
  return { open, grant, token: minted.token, url: a2aOpenUrl({ origin: input.origin, token: minted.token }) };
}

export type A2aOpenCreateResult =
  | ({
      ok: true;
      /** True when this call opened the link; false when a person must still confirm. */
      opened: true;
      publication: A2aPublishedAgent;
    } & A2aOpenLink)
  | {
      ok: true;
      opened: false;
      open: A2aOpenPublication;
      publication: A2aPublishedAgent;
    }
  | A2aOpenRefusal;

/**
 * Open a sandboxed agent to anyone, in one call.
 *
 * MANAGEMENT AUTHORITY, which is the ruling: an agent may do this on its
 * operator's behalf. What bounds it is not a person's click but the eligibility
 * question -- only an agent whose local resource principal is exactly
 * `sandboxed` can be opened at all, and it is asked here, again on every
 * request, and again at the turn.
 *
 * Running it against a link that is already live or suspended is refused rather
 * than silently re-terming it: an agent quietly changing the terms of a public
 * link while nobody is looking is the one thing the confirmation card used to
 * stop, and `update` is the honest way to change them.
 *
 * With `a2a.open.requireConfirmation` on this creates the `pending` row instead
 * and answers `opened: false`, and the caller's own words send the person to
 * the page.
 */
export async function createOpenPublication(input: {
  publicationId: string;
  proposal?: A2aOpenProposal;
  /**
   * The origin to build the address from. The caller resolves it.
   *
   * Required for the one-step open and unused when a person will confirm, so a
   * caller that has no origin is refused at the moment there would have been an
   * address rather than after the link exists.
   */
  origin: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
  /** Test seam: the instance setting, when a caller already holds the config. */
  config?: unknown;
}): Promise<A2aOpenCreateResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return refuse("missing_scope", { scope: "scope" in authorized ? authorized.scope : undefined });
  }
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

  const wantsConfirmation = resolveA2aOpenRequiresConfirmation(input.config);
  if (!wantsConfirmation && !input.origin) {
    return refuse("no_origin", {
      detail:
        "this instance has no configured public URL (EASY_GATEWAY_PUBLIC_URL), so there is no address a visitor could reach",
    });
  }

  let open: A2aOpenPublication;
  if (existing) {
    const updated = await updateA2aOpenPublicationSettings({
      publicationId: input.publicationId,
      patch: proposed.patch,
      now: input.now,
    });
    if (!updated) {
      return refuse("not_open", { detail: "the proposal went away while it was being written" });
    }
    open = updated;
  } else {
    open = await createPendingA2aOpenPublication({
      publicationId: input.publicationId,
      caps: proposed.caps,
      ...(proposed.patch.originAllowlist ? { originAllowlist: proposed.patch.originAllowlist } : {}),
      ...(typeof proposed.patch.visitorNotice === "string" ? { visitorNotice: proposed.patch.visitorNotice } : {}),
      now: input.now,
    });
  }

  if (wantsConfirmation) {
    return { ok: true, opened: false, open, publication: resolved.publication };
  }

  const link = await mintOpenLink({
    publicationId: input.publicationId,
    origin: input.origin as string,
    ...(input.now ? { now: input.now } : {}),
  });
  if ("ok" in link) {
    return link;
  }
  return { ok: true, opened: true, publication: resolved.publication, ...link };
}

export type A2aOpenConfirmResult = ({ ok: true; publication: A2aPublishedAgent } & A2aOpenLink) | A2aOpenRefusal;

/**
 * A person opens the link, on an instance that asked for the click back.
 *
 * Unreachable in the default configuration, because nothing creates a `pending`
 * row unless `a2a.open.requireConfirmation` is on. It is kept whole rather than
 * reduced to a branch of the one-step path, because the operators who turn that
 * setting on are the ones who want exactly what was built and reviewed: the
 * freshness check, the human-only surface, and a card whose contents are the
 * whole of their consent.
 *
 * The eligibility question is asked again here rather than trusted from the
 * proposal, because minutes or days may have passed and an operator can take an
 * agent out of the jail at any moment.
 */
export async function confirmOpenPublication(input: {
  publicationId: string;
  /**
   * THE `updatedAtMs` THE PAGE READ, and the whole of what makes the
   * confirmation card mean what it says.
   *
   * `createOpenPublication` is management authority, so an AGENT may call it,
   * and it replaces the terms of a pending proposal. Between the operator's page
   * reading the proposal and their click, an agent could therefore change the
   * allowance, the retention, the allowlist and the visitor notice, and the
   * person would rubber-stamp terms they never read. That window is the human's
   * decision time, which is the longest one in the flow.
   *
   * Required rather than optional: an optional freshness check is one a caller
   * forgets to pass. The page re-reads and asks again.
   */
  expectedUpdatedAtMs: number;
  /** The operator's own final say on the terms, applied before the link exists. */
  settings?: A2aOpenSettingsPatch;
  /** The origin to build the link from. The caller resolves it. */
  origin: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenConfirmResult> {
  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    return authorized.reason === "human_confirmation_required"
      ? refuse("human_confirmation_required")
      : refuse("missing_scope", { scope: authorized.scope });
  }
  if (!input.origin) {
    return refuse("no_origin", {
      detail:
        "this instance has no configured public URL (EASY_GATEWAY_PUBLIC_URL), so there is no address a visitor could reach",
    });
  }
  const pending = getA2aOpenPublication(input.publicationId);
  if (!pending) {
    return refuse("not_open", { detail: "nothing has been prepared for this publication" });
  }
  if (pending.state !== "pending") {
    return refuse("already_open", { detail: "this publication already has a public link" });
  }
  if (pending.updatedAtMs !== input.expectedUpdatedAtMs) {
    // The terms moved between the read and the click. Refuse rather than open
    // something the person did not read: their consent is the card's contents.
    return refuse("invalid_settings", {
      field: "updatedAtMs",
      detail: "the proposal changed after it was shown; read it again before confirming",
    });
  }
  const resolved = await resolveLocalPublicationForOpen(input.publicationId, input.now);
  if (!resolved.ok) {
    return resolved;
  }
  const ineligible = requireOpenEligibility(resolved.publication);
  if (ineligible) {
    return ineligible;
  }
  if (input.settings) {
    const validated = validateA2aOpenSettings(input.settings);
    if (!validated.ok) {
      return refuseSettings(validated.rejection);
    }
    await updateA2aOpenPublicationSettings({
      publicationId: input.publicationId,
      patch: validated.patch,
      now: input.now,
    });
  }

  const link = await mintOpenLink({
    publicationId: input.publicationId,
    origin: input.origin,
    ...(input.now ? { now: input.now } : {}),
  });
  if ("ok" in link) {
    return link;
  }
  return { ok: true, publication: resolved.publication, ...link };
}
