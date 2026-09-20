/**
 * What an operator does to a link after it exists: edit the terms, suspend it,
 * resume it, give it a new address, or end it.
 *
 * ONE RULE DECIDES WHO MAY DO WHICH, and it is worth stating once rather than
 * per function: anything that ADMITS the public or RAISES what it may spend is a
 * person's, and anything that NARROWS or ENDS access is management an agent may
 * do on its operator's behalf. So `suspend` and `close` take management
 * authority, while `update`, `resume` and `rotate` are human-only. Resuming is
 * in the first list and not the second because an operator's suspend is a safety
 * act, and an agent that could undo it would defeat the switch; rotating is
 * there because it hands back the credential and ends every live conversation.
 *
 * SUSPENDING IS NOT REVOKING. `revoked` is terminal in the grant vocabulary and
 * takes every conversation with it, which is exactly what an operator flipping a
 * switch because something looks odd does not want. So suspension is a state on
 * the open row, it takes effect on the next request, and resuming puts the
 * conversations back in reach untouched.
 */

import { markA2aContextsRevoked } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { authorizeA2aPairingConfirmation, authorizeA2aPairingManagement, type A2aPairingCaller } from "../pairing/authz.js";
import { appendA2aPairingNotice } from "../pairing/notices.js";
import { revokeA2aGrantById } from "../service.js";
import {
  requireOpenEligibility,
  resolveLocalPublicationForOpen,
  type A2aOpenRefusal,
} from "./lifecycle.js";
import { validateA2aOpenSettings } from "./settings.js";
import {
  deleteA2aOpenPublication,
  getA2aOpenPublication,
  resumeA2aOpenPublication as markA2aOpenPublicationResumed,
  rotateA2aOpenPublicationTokenHash,
  suspendA2aOpenPublication,
  updateA2aOpenPublicationSettings,
} from "./store.js";
import { mintA2aOpenToken } from "./token.js";
import { a2aOpenUrl, type A2aOpenPublication, type A2aOpenSettingsPatch } from "./types.js";

export type A2aOpenManageResult = { ok: true; open: A2aOpenPublication } | A2aOpenRefusal;

function refuse(reason: A2aOpenRefusal["reason"], extra?: Omit<A2aOpenRefusal, "ok" | "reason">): A2aOpenRefusal {
  return { ok: false, reason, ...extra };
}

function requirePerson(caller: A2aPairingCaller): A2aOpenRefusal | null {
  const authorized = authorizeA2aPairingConfirmation(caller);
  if (authorized.ok) {
    return null;
  }
  return authorized.reason === "human_confirmation_required"
    ? refuse("human_confirmation_required")
    : refuse("missing_scope", { scope: authorized.scope });
}

function requireManagement(caller: A2aPairingCaller): A2aOpenRefusal | null {
  const authorized = authorizeA2aPairingManagement(caller);
  return authorized.ok
    ? null
    : refuse("missing_scope", { scope: "scope" in authorized ? authorized.scope : undefined });
}

/** The operator's edit: any cap, the allowlist, the notice, the tool switch. */
export async function updateOpenPublicationSettings(input: {
  publicationId: string;
  settings: A2aOpenSettingsPatch;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenManageResult> {
  const denied = requirePerson(input.caller);
  if (denied) {
    return denied;
  }
  if (!getA2aOpenPublication(input.publicationId)) {
    return refuse("not_open");
  }
  const validated = validateA2aOpenSettings(input.settings);
  if (!validated.ok) {
    return refuse("invalid_settings", { field: validated.rejection.field, detail: validated.rejection.detail });
  }
  const updated = await updateA2aOpenPublicationSettings({
    publicationId: input.publicationId,
    patch: validated.patch,
    now: input.now,
  });
  return updated ? { ok: true, open: updated } : refuse("not_open");
}

/**
 * Stop admitting, on the next request, keeping every conversation.
 *
 * Management authority on purpose: stopping a public link is the one thing
 * nobody should have to wait for a person to do.
 */
export async function suspendOpenPublication(input: {
  publicationId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenManageResult> {
  const denied = requireManagement(input.caller);
  if (denied) {
    return denied;
  }
  const open = getA2aOpenPublication(input.publicationId);
  if (!open) {
    return refuse("not_open");
  }
  if (open.state === "suspended") {
    return { ok: true, open };
  }
  if (open.state !== "open") {
    return refuse("not_open", { detail: "this publication has no live public link to suspend" });
  }
  const suspended = await suspendA2aOpenPublication({
    publicationId: input.publicationId,
    reason: "operator",
    now: input.now,
  });
  return suspended ? { ok: true, open: suspended } : refuse("not_open");
}

/**
 * Admit again, after asking the eligibility question afresh.
 *
 * A link that suspended itself because its agent left the jail must not come
 * back merely because somebody pressed resume: the answer is asked again here,
 * so an operator who has not put the agent back in the jail is told why rather
 * than handed a link that would suspend itself on the next request anyway.
 */
export async function resumeOpenPublication(input: {
  publicationId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenManageResult> {
  const denied = requirePerson(input.caller);
  if (denied) {
    return denied;
  }
  const open = getA2aOpenPublication(input.publicationId);
  if (!open) {
    return refuse("not_open");
  }
  if (open.state === "open") {
    return { ok: true, open };
  }
  if (open.state !== "suspended") {
    return refuse("not_open", { detail: "this publication has no suspended public link" });
  }
  const resolved = await resolveLocalPublicationForOpen(input.publicationId, input.now);
  if (!resolved.ok) {
    return resolved;
  }
  const ineligible = requireOpenEligibility(resolved.publication);
  if (ineligible) {
    return ineligible;
  }
  const grant = open.grantId ? getA2aGrant(open.grantId) : null;
  if (!grant || grant.state === "revoked") {
    // The grant behind it was ended, by unpublishing or by an operator revoking
    // it directly. Resuming would put the row back in a state that admits
    // nobody anyway, and it would say `open` while doing it.
    return refuse("not_open", { detail: "the grant behind this link was ended; open it again to mint a new one" });
  }
  const resumed = await markA2aOpenPublicationResumed({
    publicationId: input.publicationId,
    ...(input.now ? { now: input.now } : {}),
  });
  return resumed ? { ok: true, open: resumed } : refuse("not_open");
}

export type A2aOpenRotateResult =
  | {
      ok: true;
      open: A2aOpenPublication;
      /** The new credential, returned once. The old one stops working. */
      token: string;
      url: string;
      /** Conversations the old address was holding, all of them now ended. */
      endedConversations: number;
    }
  | A2aOpenRefusal;

/**
 * A new address, which is what "give me a new link" has to mean.
 *
 * The old token stops working in the same write and every conversation it
 * carried ends, because a visitor holding a conversation id would otherwise keep
 * a chat alive through an address the operator believes they revoked.
 */
export async function rotateOpenPublicationToken(input: {
  publicationId: string;
  origin: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenRotateResult> {
  const denied = requirePerson(input.caller);
  if (denied) {
    return denied;
  }
  if (!input.origin) {
    return refuse("no_origin", {
      detail: "this instance has no configured public URL, so there is no address a visitor could reach",
    });
  }
  const open = getA2aOpenPublication(input.publicationId);
  if (!open || open.state === "pending" || !open.grantId) {
    return refuse("not_open", { detail: "this publication has no public link to rotate" });
  }
  const minted = mintA2aOpenToken();
  const rotated = await rotateA2aOpenPublicationTokenHash({
    publicationId: input.publicationId,
    tokenHash: minted.tokenHash,
    now: input.now,
  });
  if (!rotated) {
    return refuse("not_open");
  }
  const endedConversations = await markA2aContextsRevoked(open.grantId, input.now ?? Date.now);
  return {
    ok: true,
    open: rotated,
    token: minted.token,
    url: a2aOpenUrl({ origin: input.origin, token: minted.token }),
    endedConversations,
  };
}

export type A2aOpenCloseResult =
  | { ok: true; publicationId: string; revokedGrant: boolean }
  | A2aOpenRefusal;

/**
 * End the link for good.
 *
 * The grant is revoked terminally, which ends its conversations in the same
 * write, and the row is taken away. There is deliberately no `closed` state: a
 * later re-open mints a fresh grant and a fresh token rather than reviving an
 * approval a person ended, which is what keeps `revoked` meaning revoked.
 *
 * Management authority, because ending access is the direction that cannot hurt
 * anybody, and it is the same authority `a2a.grant.revoke` already takes.
 */
export async function closeOpenPublication(input: {
  publicationId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aOpenCloseResult> {
  const denied = requireManagement(input.caller);
  if (denied) {
    return denied;
  }
  const open = getA2aOpenPublication(input.publicationId);
  if (!open) {
    return refuse("not_open");
  }
  let revokedGrant = false;
  if (open.grantId) {
    const before = getA2aGrant(open.grantId);
    const grant = await revokeA2aGrantById(open.grantId, input.now ?? Date.now);
    revokedGrant = !!grant && before?.state !== "revoked";
    if (revokedGrant) {
      await appendA2aOpenClosedNotice(input.publicationId, open.grantId);
    }
  }
  await deleteA2aOpenPublication(input.publicationId);
  return { ok: true, publicationId: input.publicationId, revokedGrant };
}

/**
 * Tell the operator their public link is closed, in the words that are true of
 * a link rather than of a peer.
 *
 * The revoked card is the existing one, with the grantee named as open, because
 * a second card type for the same event is a second thing to keep in step. What
 * the wording has to avoid is the default fallback, which says a grant to "a
 * peer" was revoked when what actually happened is that a public address stopped
 * answering.
 */
async function appendA2aOpenClosedNotice(publicationId: string, grantId: string): Promise<void> {
  const publication = getA2aPublishedAgent(publicationId);
  await appendA2aPairingNotice({
    kind: "revoked",
    grantId,
    grantee: "open",
    peerLabel: "",
    agentLabel: publication?.displayName ?? publication?.hostAgentId ?? "an agent",
    direction: "export",
  });
}
