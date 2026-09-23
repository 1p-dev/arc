/**
 * The agent-sharing calls, as one client surface.
 *
 * Thin on purpose: every method is one `gateway.request` with the contract's
 * name and the contract's shape, so the page composes screens and this file
 * owns the wire. Two of them, `code` and `approve`, are refused by the runtime
 * to anything that is not an authenticated person; they are called from the
 * page and from nowhere else, which is why they are not wrapped in anything
 * reusable by an agent-facing path.
 *
 * Errors come back as `A2aRpcError` carrying the runtime's own `code` and
 * `message`. The message is rendered verbatim. Nothing here, and nothing that
 * calls it, decides behaviour by reading the words in it: Easy is used in every
 * language and the runtime is the layer that speaks.
 */

import type { GatewayClient } from "@/gateway/client";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import {
  A2A_RPC,
  type A2aChatInviteCreateResult,
  type A2aChatJoinResult,
  type A2aGrantRevokeResult,
  type A2aImportedListResult,
  type A2aImportedRefreshResult,
  type A2aImportedRemoveResult,
  type A2aOpenCloseResult,
  type A2aOpenConfirmResult,
  type A2aOpenCreateResult,
  type A2aOpenListResult,
  type A2aOpenPublicationRow,
  type A2aOpenRotateResult,
  type A2aPairApproveResult,
  type A2aPairClaimResult,
  type A2aPairPollResult,
  type A2aPairCodeResult,
  type A2aPairListResult,
  type A2aPairRequestResult,
  type A2aPeerListResult,
  type A2aPeerRenameResult,
  type A2aPublicationListResult,
  type A2aPublishResult,
  type A2aSharePreviewResult,
  type A2aUnpublishResult,
} from "@/lib/a2a-connections";

export class A2aRpcError extends Error {
  readonly code: string;
  /** The runtime's refusal token, when it sent one. Branch on this, never on the message. */
  readonly reason: string | undefined;
  /** Exactly what the runtime sent, before it was worded for a person. */
  readonly raw: string;

  constructor(code: string, raw: string, reason?: string, detail?: string) {
    super(reason ? a2aRefusalSentence(reason, detail ?? "") : a2aRefusalSentence(raw));
    this.name = "A2aRpcError";
    this.code = code;
    this.reason = reason;
    this.raw = raw;
  }
}

async function call<T>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const res = await gateway.request(method, params);
  if (!res.ok) {
    throw new A2aRpcError(
      res.error?.code ?? "unknown",
      res.error?.message ?? `${method} failed`,
      res.error?.details?.reason,
      res.error?.details?.detail,
    );
  }
  return (res.payload ?? {}) as T;
}

export function a2aPublish(
  gateway: GatewayClient,
  params: {
    agentId: string;
    /** The name and description on the share card. Empty string clears one. */
    displayName?: string;
    description?: string;
    /** Mint a new link, so the one already given out stops working. */
    newLink?: boolean;
    /** Where new chats with it land. Null puts them back in the default project; absent leaves it. */
    projectId?: string | null;
  },
): Promise<A2aPublishResult> {
  return call<A2aPublishResult>(gateway, A2A_RPC.publish, params);
}

/**
 * The card behind a link somebody pasted, fetched by the RUNTIME.
 *
 * Never by this browser: a page that fetched it would be the operator's own
 * machine calling a stranger's host the moment they pasted a link. It discloses
 * nothing and grants nothing, so it is safe to call as soon as the box has
 * something in it.
 */
export function a2aSharePreview(gateway: GatewayClient, url: string): Promise<A2aSharePreviewResult> {
  return call<A2aSharePreviewResult>(gateway, A2A_RPC.sharePreview, { url });
}

export function a2aUnpublish(
  gateway: GatewayClient,
  publicationId: string,
): Promise<A2aUnpublishResult> {
  return call<A2aUnpublishResult>(gateway, A2A_RPC.unpublish, { publicationId });
}

export function a2aPublicationList(gateway: GatewayClient): Promise<A2aPublicationListResult> {
  return call<A2aPublicationListResult>(gateway, A2A_RPC.publicationList);
}

export function a2aPairRequest(
  gateway: GatewayClient,
  params: { url: string; label?: string },
): Promise<A2aPairRequestResult> {
  return call<A2aPairRequestResult>(gateway, A2A_RPC.pairRequest, params);
}

/**
 * The code for one of OUR outgoing requests, for a person to read out.
 *
 * The only call in this file that returns a secret. It is made when the person
 * asks to see the code and never on a list refresh, so a code is not sitting in
 * memory behind a page nobody is looking at.
 */
export function a2aPairCode(gateway: GatewayClient, requestId: string): Promise<A2aPairCodeResult> {
  return call<A2aPairCodeResult>(gateway, A2A_RPC.pairCode, { requestId });
}

/**
 * Ask the other installation whether a person over there has approved yet.
 *
 * Reports and imports nothing, which is why the page may run it on a beat. What
 * finishes an import is `a2aPairClaim`, and a person has to press it.
 */
export function a2aPairPoll(gateway: GatewayClient, requestId: string): Promise<A2aPairPollResult> {
  return call<A2aPairPollResult>(gateway, A2A_RPC.pairPoll, { requestId });
}

/**
 * Finish the import, because our person says the other person accepted the code.
 *
 * Refused to anything that is not an authenticated person, beside `a2aPairCode`
 * and `a2aPairApprove`. The runtime asks the other installation again itself;
 * nothing this call says about the state is believed.
 */
export function a2aPairClaim(
  gateway: GatewayClient,
  requestId: string,
  /** The project the person is in, where the imported agent is filed. Absent means the default project. */
  projectId?: string | null,
): Promise<A2aPairClaimResult> {
  return call<A2aPairClaimResult>(gateway, A2A_RPC.pairClaim, projectId ? { requestId, projectId } : { requestId });
}

export function a2aPairList(
  gateway: GatewayClient,
  params: { direction?: "import" | "export" } = {},
): Promise<A2aPairListResult> {
  return call<A2aPairListResult>(gateway, A2A_RPC.pairList, params);
}

/**
 * Approve an incoming request with the code the other person read out.
 *
 * `code` is passed exactly as typed, empty string included: an empty box is a
 * wrong code and must cost an attempt like any other, so the page does not
 * refuse it locally and hand the person a different answer from the runtime's.
 */
export function a2aPairApprove(
  gateway: GatewayClient,
  params: { requestId: string; code: string },
): Promise<A2aPairApproveResult> {
  return call<A2aPairApproveResult>(gateway, A2A_RPC.pairApprove, params);
}

export function a2aPairReject(gateway: GatewayClient, requestId: string): Promise<{ requestId: string }> {
  return call<{ requestId: string }>(gateway, A2A_RPC.pairReject, { requestId });
}

export function a2aPeerList(gateway: GatewayClient): Promise<A2aPeerListResult> {
  return call<A2aPeerListResult>(gateway, A2A_RPC.peerList);
}

/** This installation's own name for a connection; null or empty clears it. It never leaves here. */
export function a2aPeerRename(
  gateway: GatewayClient,
  peerId: string,
  label: string | null,
): Promise<A2aPeerRenameResult> {
  return call<A2aPeerRenameResult>(gateway, A2A_RPC.peerRename, { peerId, label });
}

export function a2aGrantRevoke(gateway: GatewayClient, grantId: string): Promise<A2aGrantRevokeResult> {
  return call<A2aGrantRevokeResult>(gateway, A2A_RPC.grantRevoke, { grantId });
}

export function a2aImportedList(gateway: GatewayClient): Promise<A2aImportedListResult> {
  return call<A2aImportedListResult>(gateway, A2A_RPC.importedList);
}

export function a2aImportedRemove(
  gateway: GatewayClient,
  localAgentId: string,
): Promise<A2aImportedRemoveResult> {
  return call<A2aImportedRemoveResult>(gateway, A2A_RPC.importedRemove, { localAgentId });
}

/**
 * Fetch a shared agent's card again: its name, its description, its face.
 *
 * ON DEMAND ONLY, and there is deliberately no periodic caller. The picture is
 * imported and kept (operator ruling, 2026-09-20), so a timer that re-fetched
 * it would let a face change after the person who approved it stopped looking.
 * A person pressing the button is the whole authorisation.
 *
 * The result carries the card even when the other installation could not be
 * reached, with `fetched: false`. Draw it; do not treat it as an error.
 */
export function a2aImportedRefresh(
  gateway: GatewayClient,
  localAgentId: string,
): Promise<A2aImportedRefreshResult> {
  return call<A2aImportedRefreshResult>(gateway, A2A_RPC.importedRefresh, { localAgentId });
}

// ---------------------------------------------------------------------------
// Public links: the second admission class
// ---------------------------------------------------------------------------

/**
 * Open a published sandboxed agent to anyone, and get the address back once.
 *
 * ONE CALL, and the address is in its result. Opening needs no approval on the
 * operator's ruling of 2026-09-20, so `opened` is true and `url` is present on
 * every instance but one: an instance that set `a2a.open.requireConfirmation`
 * gets a pending row and no address, and a person clicks `a2aOpenConfirm`.
 *
 * The three limits are sent only when the operator asked for them. An omitted
 * one is left off, and an explicit null is the same thing said deliberately,
 * which is what the page sends when somebody clears a box they had filled in.
 */
export function a2aOpenCreate(
  gateway: GatewayClient,
  params: {
    publicationId: string;
    dailyAllowance?: number | null;
    turnsPerConversation?: number | null;
    retentionDays?: number | null;
    originAllowlist?: string[];
    visitorNotice?: string;
  },
): Promise<A2aOpenCreateResult> {
  return call<A2aOpenCreateResult>(gateway, A2A_RPC.openCreate, params);
}

/**
 * The click, on an instance that asked for one.
 *
 * `expectedUpdatedAtMs` is the `updatedAtMs` the page read, and it is required:
 * changing a pending proposal's terms is management authority, so between the
 * card being drawn and the person clicking it an agent could have moved the
 * allowance, the retention and the notice. If the row moved, the call is
 * refused and the page reads it again rather than confirming something else.
 */
export function a2aOpenConfirm(
  gateway: GatewayClient,
  params: { publicationId: string; expectedUpdatedAtMs: number },
): Promise<A2aOpenConfirmResult> {
  return call<A2aOpenConfirmResult>(gateway, A2A_RPC.openConfirm, params);
}

export function a2aOpenList(gateway: GatewayClient): Promise<A2aOpenListResult> {
  return call<A2aOpenListResult>(gateway, A2A_RPC.openList);
}

/**
 * Change the terms of a link that is already live, without rotating it.
 *
 * Here because the alternative is not "leave it alone": an operator who opened
 * with no daily allowance and then wants one would otherwise have to close and
 * re-open, which mints a new address and breaks every website already carrying
 * the old one. Every field is optional and an absent one is left alone, so the
 * page sends the three the form holds and nothing else.
 */
export function a2aOpenUpdate(
  gateway: GatewayClient,
  params: {
    publicationId: string;
    settings: {
      dailyAllowance?: number | null;
      turnsPerConversation?: number | null;
      retentionDays?: number | null;
    };
  },
): Promise<{ open: A2aOpenPublicationRow }> {
  return call<{ open: A2aOpenPublicationRow }>(gateway, A2A_RPC.openUpdate, params);
}

/** Stop admitting, keep the conversations. Undoable, which is why it is a state. */
export function a2aOpenSuspend(
  gateway: GatewayClient,
  publicationId: string,
): Promise<{ open: A2aOpenPublicationRow }> {
  return call<{ open: A2aOpenPublicationRow }>(gateway, A2A_RPC.openSuspend, { publicationId });
}

/** Admit again, after the runtime asks the sandbox question afresh. */
export function a2aOpenResume(
  gateway: GatewayClient,
  publicationId: string,
): Promise<{ open: A2aOpenPublicationRow }> {
  return call<{ open: A2aOpenPublicationRow }>(gateway, A2A_RPC.openResume, { publicationId });
}

/** A new address. The old one stops working and its conversations end. */
export function a2aOpenRotate(
  gateway: GatewayClient,
  publicationId: string,
): Promise<A2aOpenRotateResult> {
  return call<A2aOpenRotateResult>(gateway, A2A_RPC.openRotate, { publicationId });
}

/** End it for good: the grant is revoked terminally and the row goes. */
export function a2aOpenClose(
  gateway: GatewayClient,
  publicationId: string,
): Promise<A2aOpenCloseResult> {
  return call<A2aOpenCloseResult>(gateway, A2A_RPC.openClose, { publicationId });
}

/** Invite another connection into a hosted chat. The link comes back once. */
export function a2aChatInviteCreate(
  gateway: GatewayClient,
  params: { sessionKey: string; expiresInDays?: number; maxUses?: number },
): Promise<A2aChatInviteCreateResult> {
  return call<A2aChatInviteCreateResult>(gateway, A2A_RPC.chatInviteCreate, params);
}

/** Join a chat another installation hosts, from the invite link it gave. */
export function a2aChatJoin(gateway: GatewayClient, link: string): Promise<A2aChatJoinResult> {
  return call<A2aChatJoinResult>(gateway, A2A_RPC.chatJoin, { link });
}
