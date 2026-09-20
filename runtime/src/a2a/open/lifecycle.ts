/**
 * An agent PREPARES an open publication and a person CONFIRMS it.
 *
 * Publishing already works the other way round, and correctly: an agent may
 * publish because publishing grants nothing. Opening is different in kind,
 * because it is the act that admits the public and commits the model budget, so
 * it takes the pattern this feature already built for pairing and the closest
 * existing surface already uses, where no agent tool issues an API key and the
 * assistant can only take the operator to the page.
 *
 * THE HUMAN-ONLY HALF IS A PROPERTY OF THE SURFACE, NOT A CHECK IN A HANDLER,
 * AND THERE ARE TWO MECHANISMS, ONE PER PATH. On the gateway path, `confirm` is
 * on `A2A_HUMAN_ONLY_RPC_METHODS` and the wrapper refuses any connection that is
 * not a person's page. On the in-process tool path, the management tool's
 * ARGUMENT UNION contains no action that reaches this, and the pairing
 * authoriser below refuses an agent caller outright.
 *
 * WHAT THIS MODULE'S OWN CHECK IS WORTH, EXACTLY, because the comment here used
 * to claim a third layer it does not have: `callerFor` in the gateway handlers
 * returns `{kind: "human"}` unconditionally, so `authorizeA2aPairingConfirmation`
 * is satisfied by construction for every gateway-dispatched call and only the
 * client-mode gate stands between a caller and this function. It is a real
 * boundary on the tool path and a scope check on the gateway path. Two
 * mechanisms, one per path, is still defence in depth; three on one path was
 * never true, and a comment that overstates a security property is how the next
 * reader decides not to look.
 *
 * THE TOKEN LEAVES THIS MODULE EXACTLY ONCE, from `confirmOpenPublication` and
 * from `rotateOpenPublicationToken` beside it. Only its hash is stored, so an
 * operator who loses the link rotates rather than reads it back, and nothing
 * that reads the row later can leak it. That is the same trade section 01 makes
 * for a pairing code, taken for a credential that is strictly stronger.
 */

import { A2A_OPEN_GRANT_DIRECTION, type A2aOpenPublication } from "./types.js";
import { a2aOpenCapsFromProposal, validateA2aOpenSettings, type A2aOpenSettingsRejection } from "./settings.js";
import {
  createPendingA2aOpenPublication,
  getA2aOpenPublication,
  markA2aOpenPublicationOpen,
  updateA2aOpenPublicationSettings,
} from "./store.js";
import { a2aOpenIneligibilityDetail, resolveA2aOpenEligibility } from "./eligibility.js";
import { mintA2aOpenToken } from "./token.js";
import { A2A_OPEN_GRANTEE_PEER_ID, a2aOpenUrl, type A2aOpenProposal, type A2aOpenSettingsPatch } from "./types.js";
import {
  authorizeA2aPairingConfirmation,
  authorizeA2aPairingManagement,
  type A2aPairingCaller,
} from "../pairing/authz.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPublishedAgent } from "../store/types.js";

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

export type A2aOpenPrepareResult =
  | { ok: true; open: A2aOpenPublication; publication: A2aPublishedAgent }
  | A2aOpenRefusal;

/**
 * Propose an open publication, in a state that admits nobody.
 *
 * Management authority, so an agent may do it on its operator's behalf: the row
 * it creates has no grant and no token, so it is a request with the terms filled
 * in rather than a link. Running it again while the proposal is still pending
 * replaces the terms; running it against a link that is already live or
 * suspended is refused, because re-terming a live public link is not something
 * an agent gets to do while nobody is looking.
 */
export async function prepareOpenPublication(input: {
  publicationId: string;
  proposal?: A2aOpenProposal;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenPrepareResult> {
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
      detail: "this publication already has a public link; suspend or close it before proposing another",
    });
  }
  if (existing) {
    const updated = await updateA2aOpenPublicationSettings({
      publicationId: input.publicationId,
      patch: proposed.patch,
      now: input.now,
    });
    return updated
      ? { ok: true, open: updated, publication: resolved.publication }
      : refuse("not_open", { detail: "the proposal went away while it was being written" });
  }
  const open = await createPendingA2aOpenPublication({
    publicationId: input.publicationId,
    caps: proposed.caps,
    ...(proposed.patch.originAllowlist ? { originAllowlist: proposed.patch.originAllowlist } : {}),
    ...(typeof proposed.patch.visitorNotice === "string" ? { visitorNotice: proposed.patch.visitorNotice } : {}),
    now: input.now,
  });
  return { ok: true, open, publication: resolved.publication };
}

export type A2aOpenConfirmResult =
  | {
      ok: true;
      open: A2aOpenPublication;
      publication: A2aPublishedAgent;
      grant: A2aGrant;
      /**
       * THE CREDENTIAL, RETURNED ONCE AND NEVER AGAIN.
       *
       * Only its hash is stored. A caller that does not show this to the person
       * in front of it has lost the link, and the answer to that is `rotate`.
       */
      token: string;
      /** The address to send somebody. It contains the token. */
      url: string;
    }
  | A2aOpenRefusal;

/**
 * A person opens the link.
 *
 * The eligibility question is asked again here rather than trusted from the
 * proposal, because minutes or days may have passed since an agent prepared it
 * and an operator can take an agent out of the jail at any moment.
 *
 * The grant is minted here and only here: one `a2a_grants` row, `export`,
 * `active`, grantee `@open`, with no return origin because there is no approved
 * pairing to take one from. The partial unique index on the grant table then
 * gives one live open grant per publication for free.
 */
export async function confirmOpenPublication(input: {
  publicationId: string;
  /**
   * THE `updatedAtMs` THE PAGE READ, and the whole of what makes the
   * confirmation card mean what it says.
   *
   * `prepare` is management authority, so an AGENT may call it, and it replaces
   * the terms of a pending proposal. Between the operator's page reading the
   * proposal and their click, an agent could therefore change the allowance, the
   * retention, the allowlist and the visitor notice, and the person would
   * rubber-stamp terms they never read. That window is the human's decision
   * time, which is the longest one in the flow.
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

  // REUSE A LIVE OPEN GRANT RATHER THAN MINTING A SECOND.
  //
  // Two confirms arriving together both pass the `pending` check above, because
  // there are awaits between it and the insert and the gateway dispatches each
  // request on its own task. `createA2aGrant` is a bare INSERT under the partial
  // unique index, so the loser used to throw SQLITE_CONSTRAINT_UNIQUE out of the
  // handler and the operator saw a raw error for a double-click. It also makes
  // this self-healing: a crash between the insert and the state move used to
  // leave a live `@open` grant with nothing pointing at it, and every later
  // confirm threw on the index for ever with nothing to say why.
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
    // The row moved under us: a concurrent confirm won, or a close deleted it.
    // Take the grant back IF THIS CALL MINTED IT, so nothing is left live with
    // nothing pointing at it. A grant we merely found belongs to whoever opened
    // it and must not be revoked on their behalf.
    if (!existingGrant) {
      await revokeA2aGrant(grant.grantId, input.now ?? Date.now);
    }
    return refuse("not_open", { detail: "the proposal changed while it was being confirmed" });
  }
  return {
    ok: true,
    open,
    publication: resolved.publication,
    grant,
    token: minted.token,
    url: a2aOpenUrl({ origin: input.origin, token: minted.token }),
  };
}
