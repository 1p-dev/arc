/**
 * The `agent` kind's arm of the sharing service: a public link managed as a
 * share (planning/shared-documents D8, D13, D29; lanes/fold.md F4 to F7, F12).
 *
 * Every function checks the D8 authority FIRST, through core's helpers, then
 * calls the link's own lifecycle, which keeps every check it had (eligibility,
 * the pending row, the grant reuse, the write checks). Widening (open, an
 * update the classifier calls widening, resume) takes a person's own connection
 * or an approved card; narrowing (suspend, rotate, a lowering update, end) also
 * takes any operator connection and the link's own agent. The VISITOR is never
 * asked for: the link admits anyone holding it, with no request (the operator's
 * ruling of 2026-09-20, kept as this kind's rule).
 *
 * Refusals are core's envelope `{ ok: false, code, message }` with today's
 * tokens as codes and `field` on `invalid_settings`. A link is returned only to
 * a person's connection or an approved card, as core's `linkFor` does.
 */

import { requireNarrowing, requireWidening, type AuthorityCheck } from "../../sharing/authority.js";
import { emitSharesChanged } from "../../sharing/events.js";
import type { ShareRecord } from "../../sharing/store-rows.js";
import { getShareByLocalId } from "../../sharing/store.js";
import type { ShareAuthority, ShareRefusal } from "../../sharing/types.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { getSelfA2aPeer } from "../store/peers.js";
import { findA2aPublishedAgent } from "../store/publications.js";
import { createOpenPublication, type A2aOpenRefusal } from "./lifecycle.js";
import {
  closeOpenPublication,
  resumeOpenPublication,
  rotateOpenPublicationToken,
  suspendOpenPublication,
  updateOpenPublicationSettings,
} from "./manage.js";
import { agentShareSettingsPatch, normalizeAgentShareTerms, normalizeAgentShareUpdate } from "./share-terms.js";
import { getA2aOpenPublicationByShareId } from "./store.js";
import type { A2aOpenPublication } from "./types.js";
import { classifyAgentShareUpdate } from "./update-direction.js";

export type AgentShareRefusal = ShareRefusal & { field?: string };
export type AgentShareResult<T> = ({ ok: true } & T) | AgentShareRefusal;

const SAYS: Readonly<Record<A2aOpenRefusal["reason"], string>> = {
  unknown_publication: "No such publication on this instance.",
  not_local: "That agent runs on another installation, so this one cannot open it.",
  not_sandboxed: "Only a sandboxed agent can have a public link.",
  already_open: "This agent already has a public link.",
  not_open: "This agent has no public link in that state.",
  invalid_settings: "That setting is not one a public link takes.",
  no_origin: "This instance has no public address a visitor could reach.",
  identity_unavailable: "This instance cannot read its own identity or link secret.",
};

function fromLink(refusal: A2aOpenRefusal): AgentShareRefusal {
  return {
    ok: false,
    code: refusal.reason,
    message: refusal.detail ?? SAYS[refusal.reason],
    ...(refusal.field ? { field: refusal.field } : {}),
  };
}

function notFound(): AgentShareRefusal {
  return { ok: false, code: "share_not_found", message: "No public link with that share id here." };
}

/** The link's own agent may narrow it, as the share chat's agent narrows a files share (D8). */
function mayNarrow(authority: ShareAuthority, share: ShareRecord): AuthorityCheck {
  if (authority.kind === "agent" && authority.agentId === share.agentId) {
    return { ok: true };
  }
  return requireNarrowing(authority, share);
}

/** Whether this authority may be handed the link: a person's connection or an approved card. */
function mayReadLink(authority: ShareAuthority): boolean {
  return requireWidening(authority).ok;
}

function linkOf(id: string): { share: ShareRecord; open: A2aOpenPublication } | null {
  const open = getA2aOpenPublicationByShareId(id);
  const share = open ? getShareByLocalId(open.shareId) : null;
  return open && share ? { share, open } : null;
}

/** This instance's publication of a local agent, for a create that names the agent. */
function ownPublicationOf(agentId: string): string | null {
  const self = getSelfA2aPeer();
  return self ? (findA2aPublishedAgent(self.peerId, agentId)?.publicationId ?? null) : null;
}

export type AgentShareCreateInput = { publicationId?: string; agentId?: string; terms?: unknown };

/** Open a public link: widening. Answers the share and the address, to a person or an approved card. */
export async function createAgentShare(
  authority: ShareAuthority,
  input: AgentShareCreateInput,
  now: number = Date.now(),
): Promise<AgentShareResult<{ share: ShareRecord; link: string | null }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const publicationId = input.publicationId ?? (input.agentId ? ownPublicationOf(input.agentId) : null);
  if (!publicationId) {
    return fromLink({ ok: false, reason: "unknown_publication", detail: "publish the agent first, then open it" });
  }
  const terms = normalizeAgentShareTerms(input.terms);
  if (!terms.ok) {
    return terms;
  }
  const opened = await createOpenPublication({
    publicationId,
    proposal: terms.terms,
    origin: resolveA2aExpectedOrigin(),
    now: () => now,
  });
  if (!opened.ok) {
    return fromLink(opened);
  }
  const share = getShareByLocalId(opened.open.shareId);
  if (!share) {
    return notFound();
  }
  emitSharesChanged({ shareId: share.shareId });
  return { ok: true, share, link: opened.url };
}

/** Change a live link's terms, suspend or resume it: widening or narrowing by the classifier, checked per call. */
export async function updateAgentShare(
  authority: ShareAuthority,
  input: { shareId: string; update: unknown },
  now: number = Date.now(),
): Promise<AgentShareResult<{ share: ShareRecord }>> {
  const found = linkOf(input.shareId);
  if (!found) {
    return notFound();
  }
  const normalized = normalizeAgentShareUpdate(input.update);
  if (!normalized.ok) {
    return normalized;
  }
  const update = normalized.update;
  const direction = classifyAgentShareUpdate(found.open, update);
  const allowed = direction === "widening" ? requireWidening(authority) : mayNarrow(authority, found.share);
  if (!allowed.ok) {
    return allowed;
  }
  const publicationId = found.open.publicationId;
  const clock = () => now;
  const settings = agentShareSettingsPatch(update);
  if (settings) {
    const changed = await updateOpenPublicationSettings({ publicationId, settings, now: clock });
    if (!changed.ok) {
      return fromLink(changed);
    }
  }
  if (update.suspended !== undefined) {
    const switched = update.suspended
      ? await suspendOpenPublication({ publicationId, now: clock })
      : await resumeOpenPublication({ publicationId, now: clock });
    if (!switched.ok) {
      return fromLink(switched);
    }
  }
  emitSharesChanged({ shareId: found.share.shareId });
  return { ok: true, share: getShareByLocalId(found.share.localId) ?? found.share };
}

/** A new address: narrowing. The old token dies and every conversation it carried ends. */
export async function rotateAgentShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<AgentShareResult<{ share: ShareRecord; link: string | null; endedConversations: number }>> {
  const found = linkOf(input.shareId);
  if (!found) {
    return notFound();
  }
  const allowed = mayNarrow(authority, found.share);
  if (!allowed.ok) {
    return allowed;
  }
  const rotated = await rotateOpenPublicationToken({
    publicationId: found.open.publicationId,
    origin: resolveA2aExpectedOrigin(),
    now: () => now,
  });
  if (!rotated.ok) {
    return fromLink(rotated);
  }
  emitSharesChanged({ shareId: found.share.shareId });
  return {
    ok: true,
    share: getShareByLocalId(found.share.localId) ?? found.share,
    link: mayReadLink(authority) ? rotated.url : null,
    endedConversations: rotated.endedConversations,
  };
}

/**
 * End the link: narrowing. The grant is revoked, the operator told, and the
 * share row deleted with its link and conversations (F6), so a re-open is a new
 * share with a fresh grant and address. Answers the share as it ended.
 */
export async function endAgentShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<AgentShareResult<{ share: ShareRecord }>> {
  const found = linkOf(input.shareId);
  if (!found) {
    return notFound();
  }
  const allowed = mayNarrow(authority, found.share);
  if (!allowed.ok) {
    return allowed;
  }
  const closed = await closeOpenPublication({ publicationId: found.open.publicationId, now: () => now });
  if (!closed.ok) {
    return fromLink(closed);
  }
  emitSharesChanged({ shareId: found.share.shareId });
  return { ok: true, share: { ...found.share, state: "ended", endedAt: now, updatedAt: now } };
}
