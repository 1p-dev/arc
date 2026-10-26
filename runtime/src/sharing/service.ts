/**
 * The sharing service: the one facade every RPC, route and the share tool
 * call (planning/shared-documents D8, lanes/core.md "service.ts").
 *
 * Every function takes an authority and answers `{ ok: true, ... }` or a
 * refusal `{ ok: false, code, message }`; nothing a caller can cause is
 * thrown. The authority check comes before any write, and a share is looked
 * up first only where narrowing must know whose chat it is bound to.
 *
 * The send, fetch, wake and Always entry points belong to files-and-wake and
 * reach it through `files-hooks.ts`; they answer `not_built` until that lane's
 * `installShareFiles()` registers them.
 */

import { requireNarrowing, requirePerson, requireWidening } from "./authority.js";
import type { ShareUpdatePatch } from "./decide.js";
import { shareFilesHooks, type ShareFilesRpcAnswer } from "./files-hooks.js";
import { getShare, type ShareRecord } from "./store.js";
import type { ShareAuthority, ShareKind, ShareRefusal } from "./types.js";

export type ShareResult<T> = ({ ok: true } & T) | ShareRefusal;

function notBuilt(what: string): ShareRefusal {
  return { ok: false, code: "not_built", message: `${what} is not built yet.` };
}

/** The share a wire id names here, or the refusal `getShare` gives. */
export function lookupShare(shareId: string): ShareResult<{ share: ShareRecord }> {
  const lookup = getShare(shareId);
  return lookup.ok ? { ok: true, share: lookup.share } : { ok: false, code: lookup.code, message: lookup.message };
}

export type CreateShareParams = {
  sessionKey: string;
  kind: ShareKind;
  name?: string;
  documents: ReadonlyArray<{ tabId: string }>;
  expiresInDays?: number | null;
};

/** `shares.create` and an approved `share create` card: widening. */
export async function createShare(
  authority: ShareAuthority,
  params: CreateShareParams,
): Promise<ShareResult<{ share: ShareRecord; link: string | null }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  if (params.kind !== "files") {
    return { ok: false, code: "kind_not_supported", message: "Only files shares are built here." };
  }
  return notBuilt("Making a share");
}

/** An approved `share add` card: widening. */
export async function addShareDocuments(
  authority: ShareAuthority,
  params: { shareId: string; tabs: ReadonlyArray<{ tabId: string }> },
): Promise<ShareResult<{ share: ShareRecord }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  void params;
  return notBuilt("Adding documents");
}

/** `shares.update`: widening or narrowing by `classifyShareUpdate`. */
export async function updateShareSettings(
  authority: ShareAuthority,
  params: { shareId: string; patch: ShareUpdatePatch },
): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = lookupShare(params.shareId);
  if (!found.ok) {
    return found;
  }
  void authority;
  return notBuilt("Changing a share");
}

async function narrowing(
  authority: ShareAuthority,
  shareId: string,
  what: string,
): Promise<ShareResult<{ share: ShareRecord }>> {
  const found = lookupShare(shareId);
  if (!found.ok) {
    return found;
  }
  const allowed = requireNarrowing(authority, found.share);
  if (!allowed.ok) {
    return allowed;
  }
  return notBuilt(what);
}

export async function rotateShareLink(
  authority: ShareAuthority,
  params: { shareId: string },
): Promise<ShareResult<{ share: ShareRecord; link: string | null }>> {
  return narrowing(authority, params.shareId, "Rotating a link") as Promise<
    ShareResult<{ share: ShareRecord; link: string | null }>
  >;
}

export async function endShare(
  authority: ShareAuthority,
  params: { shareId: string },
): Promise<ShareResult<{ share: ShareRecord }>> {
  return narrowing(authority, params.shareId, "Ending a share");
}

export async function removeShareMember(
  authority: ShareAuthority,
  params: { shareId: string; participantId: string },
): Promise<ShareResult<{ share: ShareRecord }>> {
  return narrowing(authority, params.shareId, "Removing a member");
}

export async function leaveShare(
  authority: ShareAuthority,
  params: { shareId: string },
): Promise<ShareResult<{ share: ShareRecord }>> {
  return narrowing(authority, params.shareId, "Leaving a share");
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
): Promise<ShareResult<{ share: ShareRecord }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  void params;
  return notBuilt("Asking to join");
}

/** `shares.requests.answer`: a person's alone (D6), never a decision or an agent. */
export async function answerShareRequest(
  authority: ShareAuthority,
  params: { requestId: string; answer: "approve" | "refuse" },
): Promise<ShareResult<{ requestId: string }>> {
  const allowed = requirePerson(authority);
  if (!allowed.ok) {
    return allowed;
  }
  void params;
  return notBuilt("Answering a request");
}

// ---------------------------------------------------------------------------
// Files-and-wake's entry points (A1): named here, filled through the hooks.
// ---------------------------------------------------------------------------

export function sendShare(
  params: Parameters<ReturnType<typeof shareFilesHooks>["sendShare"]>[0],
): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().sendShare(params);
}

export function fetchFromMember(
  params: Parameters<ReturnType<typeof shareFilesHooks>["fetchFromMember"]>[0],
): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().fetchFromMember(params);
}

export function wakeChat(params: { authority: ShareAuthority; sessionKey: string }): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().wakeChat(params);
}

export function setChatAlways(
  params: Parameters<ReturnType<typeof shareFilesHooks>["setChatAlways"]>[0],
): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().setChatAlways(params);
}

export function setChatBudgetLimit(
  params: Parameters<ReturnType<typeof shareFilesHooks>["setChatBudgetLimit"]>[0],
): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().setChatBudgetLimit(params);
}

export function listShareSends(params: {
  sessionKey: string;
  shareId: string;
  filename?: string;
}): Promise<ShareFilesRpcAnswer> {
  return shareFilesHooks().listShareSends(params);
}
