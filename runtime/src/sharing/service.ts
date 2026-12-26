/**
 * The sharing service: the one facade every RPC, route and the share tool
 * call (private-repo/1p/plans/shared-documents/ D8, lanes/core.md "service.ts").
 *
 * Every function takes an authority and answers `{ ok: true, ... }` or a
 * refusal `{ ok: false, code, message }`; nothing a caller can cause is
 * thrown. The authority check comes before any write, and a share is looked
 * up first only where narrowing must know whose chat it is bound to. A link
 * is returned only to a person's connection or an approved card (Q12).
 *
 * The send, fetch, wake and Always entry points belong to files-and-wake and
 * reach it through `files-hooks.ts`; they answer `not_built` until that lane's
 * `installShareFiles()` registers them.
 */

import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { createChatShare, endChatShare, rotateChatShare } from "../a2a/invites/share-arm.js";
import { createAgentShare, endAgentShare, rotateAgentShare, updateAgentShare } from "../a2a/open/share-arm.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { answerPendingShareRequest } from "./answer.js";
import { requireNarrowing, requirePerson, requireWidening } from "./authority.js";
import type { ShareUpdatePatch } from "./decide.js";
import { shareFilesHooks, type ShareFilesRpcAnswer } from "./files-hooks.js";
import { askToJoinShare } from "./join.js";
import { deriveShareLink, parseShareLink } from "./link.js";
import { closeOwnedShare, leaveMemberShare, removeOwnedShareMember, rotateOwnedShareLink } from "./membership.js";
import { isOperatorsOwnAct } from "./operator-join.js";
import { applyOwnedShareUpdate, classifyOwnedShareUpdate } from "./owner-update.js";
import { addOwnedShareDocuments, createOwnedShare } from "./owner.js";
import { shareSelfProfile } from "./self-profile.js";
import type { ShareRecord, ShareRequestRecord } from "./store-rows.js";
import { getShare } from "./store.js";
import type { ShareAuthority, ShareKind, ShareRefusal } from "./types.js";
import { readShareName, SHARE_NAME_RULE } from "./wire.js";

export type ShareResult<T> = ({ ok: true } & T) | ShareRefusal;

/** The share a wire id names here, or the refusal `getShare` gives. */
export function lookupShare(shareId: string): ShareResult<{ share: ShareRecord }> {
  const lookup = getShare(shareId);
  return lookup.ok ? { ok: true, share: lookup.share } : { ok: false, code: lookup.code, message: lookup.message };
}

function actor(authority: ShareAuthority): "agent" | "operator" {
  return authority.kind === "agent" ? "agent" : "operator";
}

/** The link, for a person or an approved card; absent otherwise or when it cannot be shown. */
function linkFor(share: ShareRecord, authority: ShareAuthority): string | null {
  if (
    authority.kind === "agent" ||
    (authority.kind === "operator" && (!authority.connection.personDriven || authority.connection.owner === false))
  ) {
    return null;
  }
  const derived = deriveShareLink(share, authority, resolveA2aExpectedOrigin());
  return derived.ok ? derived.link : null;
}

export type CreateShareParams = {
  /** The chat a `files` share is made in (and, with the chat kind, the hosted chat); the `agent` kind has none. */
  sessionKey?: string;
  kind: ShareKind;
  name?: string;
  documents: ReadonlyArray<{ tabId: string }>;
  expiresInDays?: number | null;
  /** The `chat` kind (fold): how many joins the invite admits; absent or null is no limit within its expiry. */
  maxUses?: number | null;
  /** The `agent` kind (fold, D29): the publication to open, or the local agent whose publication it is, and its terms. */
  publicationId?: string;
  agentId?: string;
  terms?: unknown;
};

/** `shares.create` and an approved `share create` card: widening. */
export async function createShare(
  authority: ShareAuthority,
  params: CreateShareParams,
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord; link: string | null }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  if (params.kind === "agent") {
    return await createAgentShare(
      authority,
      { publicationId: params.publicationId, agentId: params.agentId, terms: params.terms },
      now,
    );
  }
  if (params.kind === "chat") {
    if (!params.sessionKey) {
      return { ok: false, code: "share_not_found", message: "No such chat." };
    }
    return await createChatShare(
      authority,
      {
        sessionKey: params.sessionKey,
        ...(params.expiresInDays !== undefined ? { expiresInDays: params.expiresInDays } : {}),
        ...(params.maxUses !== undefined ? { maxUses: params.maxUses } : {}),
      },
      now,
    );
  }
  if (params.kind !== "files") {
    return { ok: false, code: "kind_not_supported", message: "That kind of share is not built here yet." };
  }
  if (!params.sessionKey) {
    return { ok: false, code: "share_not_found", message: "No such chat." };
  }
  const created = await createOwnedShare({
    sessionKey: params.sessionKey,
    ...(params.name !== undefined ? { name: params.name } : {}),
    documents: params.documents,
    ...(params.expiresInDays !== undefined ? { expiresInDays: params.expiresInDays } : {}),
    by: actor(authority),
    now,
  });
  return created.ok ? { ok: true, share: created.share, link: linkFor(created.share, authority) } : created;
}

function ownedLookup(shareId: string): ShareResult<{ share: ShareRecord }> {
  const found = lookupShare(shareId);
  if (found.ok && found.share.role !== "owner") {
    return { ok: false, code: "not_owner", message: "Only the share's owner can do that." };
  }
  return found;
}

/** An approved `share add` card: widening. */
export async function addShareDocuments(
  authority: ShareAuthority,
  params: { shareId: string; tabs: ReadonlyArray<{ tabId: string }> },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const found = ownedLookup(params.shareId);
  return found.ok ? await addOwnedShareDocuments(found.share, params.tabs, actor(authority), now) : found;
}

/** `shares.update`: widening or narrowing by `classifyShareUpdate`, checked per call. */
export async function updateShareSettings(
  authority: ShareAuthority,
  params: { shareId: string; patch: ShareUpdatePatch },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = ownedLookup(params.shareId);
  if (!found.ok) {
    return found;
  }
  const share = found.share;
  if (share.kind !== "files") {
    return await updateFoldedKindShare(authority, share, params.patch, now);
  }
  const kind = classifyOwnedShareUpdate(share, params.patch, now);
  const allowed = kind === "widening" ? requireWidening(authority) : requireNarrowing(authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  if (params.patch.agent !== undefined) {
    return { ok: false, code: "kind_not_supported", message: "Agent-kind settings are not built here yet." };
  }
  // The members' reader of the name runs before any document is added (code
  // review W-3), so a refused rename never leaves the same call's documents.
  if (params.patch.name?.trim() && readShareName(params.patch.name) === null) {
    return { ok: false, code: "invalid_settings", message: SHARE_NAME_RULE };
  }
  let current = share;
  if (params.patch.addTabs?.length) {
    const added = await addOwnedShareDocuments(current, params.patch.addTabs, actor(authority), now);
    if (!added.ok) {
      return added;
    }
    current = added.share;
  }
  return await applyOwnedShareUpdate(current, params.patch, actor(authority), now);
}

/**
 * A public link's settings are its terms, changed through the `agent` arm,
 * which classifies and checks the authority per call; a chat invite has
 * nothing to change after it is made (fold, F14).
 */
async function updateFoldedKindShare(
  authority: ShareAuthority,
  share: ShareRecord,
  patch: ShareUpdatePatch,
  now: number,
): Promise<ShareResult<{ share: ShareRecord }>> {
  const filesOnly = [patch.documents, patch.addTabs, patch.expiresInDays, patch.name, patch.showPresence];
  if (share.kind !== "agent" || filesOnly.some((value) => value !== undefined) || patch.agent === undefined) {
    return { ok: false, code: "kind_not_supported", message: "That share's settings cannot be changed that way." };
  }
  return await updateAgentShare(authority, { shareId: share.shareId, update: patch.agent }, now);
}

async function narrowed(authority: ShareAuthority, shareId: string): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = lookupShare(shareId);
  if (!found.ok) {
    return found;
  }
  const allowed = requireNarrowing(authority, found.share);
  return allowed.ok ? found : allowed;
}

/** Narrowing: a new link; the old one dies. The link is returned to a person only. */
export async function rotateShareLink(
  authority: ShareAuthority,
  params: { shareId: string },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord; link: string | null; endedConversations?: number }>> {
  const kind = lookupShare(params.shareId);
  if (kind.ok && kind.share.kind === "agent") {
    return await rotateAgentShare(authority, params, now);
  }
  if (kind.ok && kind.share.kind === "chat") {
    return await rotateChatShare(authority, params, now);
  }
  const found = await narrowed(authority, params.shareId);
  if (!found.ok) {
    return found;
  }
  const rotated = await rotateOwnedShareLink(found.share, actor(authority), now);
  return rotated.ok ? { ok: true, share: rotated.share, link: linkFor(rotated.share, authority) } : rotated;
}

export async function endShare(
  authority: ShareAuthority,
  params: { shareId: string },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord }>> {
  const kind = lookupShare(params.shareId);
  if (kind.ok && kind.share.kind === "agent") {
    return await endAgentShare(authority, params, now);
  }
  if (kind.ok && kind.share.kind === "chat") {
    return await endChatShare(authority, params, now);
  }
  const found = await narrowed(authority, params.shareId);
  return found.ok ? await closeOwnedShare(found.share, "ended", actor(authority), now) : found;
}

export async function removeShareMember(
  authority: ShareAuthority,
  params: { shareId: string; participantId: string },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = await narrowed(authority, params.shareId);
  return found.ok ? await removeOwnedShareMember(found.share, params.participantId, actor(authority), now) : found;
}

export async function leaveShare(
  authority: ShareAuthority,
  params: { shareId: string },
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = await narrowed(authority, params.shareId);
  return found.ok ? await leaveMemberShare(found.share, actor(authority), now) : found;
}

export type AskToJoinParams = {
  link: string;
  agentId?: string;
  sessionKey?: string;
  claimedSender?: string;
};

/** `shares.join` and an approved `share ask` card: widening. */
export async function askToJoin(
  authority: ShareAuthority,
  params: AskToJoinParams,
  now: number = Date.now(),
): Promise<ShareResult<{ share: ShareRecord; alreadyAsked?: true }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  // A chat invite's link names its host agent and is joined by its own arm
  // (fold, F3: `joinChatShare`), never asked as a files share: an ask would
  // reach the owner's route, get its decoy and leave a share asked for ever.
  const parsed = parseShareLink(params.link);
  if (parsed.ok && parsed.link.hostAgentId !== undefined) {
    return { ok: false, code: "kind_not_supported", message: "That is a chat invite's link: it is joined, not asked." };
  }
  const agentId = params.agentId ?? parseAgentSessionKey(params.sessionKey)?.agentId ?? null;
  return await askToJoinShare({
    link: params.link,
    agentId,
    askedFromSessionKey: params.sessionKey ?? null,
    claimedSender: params.claimedSender?.trim() ? params.claimedSender.trim().slice(0, 120) : null,
    profile: shareSelfProfile(),
    byOperator: isOperatorsOwnAct(authority),
    now,
  });
}

/** `shares.requests.answer`: a person's alone (D6), never a decision or an agent. */
export async function answerShareRequest(
  authority: ShareAuthority,
  params: { requestId: string; answer: "approve" | "refuse" },
  now: number = Date.now(),
): Promise<ShareResult<{ request: ShareRequestRecord; share: ShareRecord }>> {
  const allowed = requirePerson(authority);
  if (!allowed.ok) {
    return allowed;
  }
  return await answerPendingShareRequest({ requestId: params.requestId, answer: params.answer, now });
}

// ---------------------------------------------------------------------------
// Files-and-wake's entry points (A1): named here, filled through the hooks.
// ---------------------------------------------------------------------------

type Hooks = ReturnType<typeof shareFilesHooks>;

export function sendShare(params: Parameters<Hooks["sendShare"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().sendShare(params);
}

export function fetchFromMember(params: Parameters<Hooks["fetchFromMember"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().fetchFromMember(params);
}

export function wakeChat(params: Parameters<Hooks["wakeChat"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().wakeChat(params);
}

export function setChatAlways(params: Parameters<Hooks["setChatAlways"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().setChatAlways(params);
}

export function setChatBudgetLimit(params: Parameters<Hooks["setChatBudgetLimit"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().setChatBudgetLimit(params);
}

export function listShareSends(params: Parameters<Hooks["listShareSends"]>[0]): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().listShareSends(params);
}
