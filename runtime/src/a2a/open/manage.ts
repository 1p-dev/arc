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
 * WHAT THE AUTHORISERS HERE ARE WORTH. `requirePerson` is a real boundary on the
 * in-process tool path, where the caller is `{kind: "agent"}`, and a scope check
 * on the gateway path, where `callerFor` returns `{kind: "human"}`
 * unconditionally and the client-mode wrapper is what actually refuses. Two
 * mechanisms, one per path.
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
  deleteA2aOpenConversations,
  deleteA2aOpenPublication,
  getA2aOpenPublication,
  listA2aOpenPublications,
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
  // CHECK THE WRITE LANDED, not that the row still reads. The UPDATE names the
  // states it will move, so a row in any other state matches nothing and the
  // read-back still returns a perfectly good row: the operator would be told
  // the address rotated, the new token would name nothing, and the OLD token
  // would still admit the whole internet. Unreachable with three states and
  // fail-open the day a fourth is added.
  if (!rotated || rotated.tokenHash !== minted.tokenHash) {
    return refuse("not_open", { detail: "the link changed state while it was being rotated" });
  }
  const endedConversations = await markA2aContextsRevoked(open.grantId, input.now ?? Date.now);
  // The turn counts go with the conversations they counted. Leaving them would
  // charge a later visitor for an earlier one's turns.
  await deleteA2aOpenConversations(input.publicationId);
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
  await deleteA2aOpenConversations(input.publicationId);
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
    // No peer to name: the grantee is the reserved literal and the open arm of
    // `noticeText` does not read this.
    peerLabel: "",
    // The PUBLICATION rather than a rendered label. The notice module derives
    // the name from it and from the direction, so that a peer's private agent
    // id can never reach a shared surface; passing a label here was the older
    // shape and would have shown this operator the neutral default for their
    // own agent.
    publication,
    direction: "export",
  });
}

/**
 * Close every public link pointed at one agent id, because that agent is going.
 *
 * WHY DELETING AN AGENT IS NOT ENOUGH ON ITS OWN. The open row's only binding to
 * an agent is `a2a_published_agents.host_agent_id`, a string. Delete the agent
 * and the link fails closed, because the resolver answers `local` for an id it
 * has no registration for and the publication suspends itself. Delete it and
 * re-create a SANDBOXED agent under the same id and the resolver answers
 * `sandboxed` again, so the published link keeps admitting and now serves a
 * different agent's ROLE.md and KNOWLEDGE/ to the internet, under a consent the
 * operator gave for the agent that used to have that name. There is no other
 * identity to check: an agent entry has no uuid and no created-at, and the
 * deletion tombstone is cleared on re-creation.
 *
 * So the link is CLOSED rather than suspended. Suspending leaves something an
 * operator can resume without being told the agent underneath it changed, and
 * the design's consent is per agent. Closing revokes the grant terminally, so
 * re-opening is a fresh decision with a fresh address.
 *
 * System authority: the caller is the teardown path, which is already the
 * operator's act. There is no `A2aPairingCaller` to pass, and inventing one
 * would be a second spelling of an authorisation that already happened.
 */
export async function closeOpenPublicationsForAgent(agentId: string): Promise<string[]> {
  const closed: string[] = [];
  for (const open of listA2aOpenPublications()) {
    const publication = getA2aPublishedAgent(open.publicationId);
    if (!publication || publication.hostAgentId !== agentId) {
      continue;
    }
    if (open.grantId) {
      await revokeA2aGrantById(open.grantId, Date.now);
    }
    await deleteA2aOpenConversations(open.publicationId);
    await deleteA2aOpenPublication(open.publicationId);
    closed.push(open.publicationId);
  }
  return closed;
}
