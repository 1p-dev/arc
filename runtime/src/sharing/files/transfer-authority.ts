/**
 * Who may move a share's bytes (private-repo/1p/plans/shared-documents/ D2, D3; lanes/
 * files-and-wake.md L2, L3; findings 1 and 3): the authority ports of the
 * `share-files` transfer consumer.
 *
 * Every set of this consumer carries the purpose `{ kind: "share-files", ref:
 * <this side's shares.local_id> }`, so a set names its share by this side's own
 * key, never by the wire id alone. A member is the peer `share:<shareId>:<participantId>`.
 *
 * - `claimsRequest`: a request on the transfer route whose set is one this
 *   side OFFERED under this purpose kind. No header is added; the set id in the
 *   path and this side's own store decide.
 * - `verifyRequest`: the signer, proved against that share's roster by core's
 *   `verifyShareMemberSignature` (D3).
 * - `mayServe`, asked on every manifest, range, HEAD and receipt: the share is
 *   live here, the peer is on its current roster and not this instance, and the
 *   document the send carries is On. A removal between two ranges stops the
 *   second.
 * - `signedFetch`, the receiving side: only to the member that announced the
 *   set, at that member's roster address, `https:` unless the two-instance test
 *   mode, and nowhere else; a refusal is the component's terminal
 *   `TransferFetchRefusal`, decided before any socket.
 */

import type { IncomingMessage } from "node:http";
import { a2aTransferFetchCaps } from "../../a2a/files/transfer-authority.js";
import { resolveA2aRequestUrl } from "../../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { normalizeA2aOrigin } from "../../a2a/origin.js";
import { A2aOutboundBlockedError } from "../../a2a/outbound-fetch.js";
import { createA2aSignedFetch } from "../../a2a/signed-fetch.js";
import { isA2aTwoInstanceTestMode } from "../../a2a/two-instance-test-mode.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import { TransferFetchRefusal, type TransferPurpose } from "../../instance-transfer/index.js";
import type { TransferFetchInit } from "../../instance-transfer/index.js";
import { isShareLive } from "../decide.js";
import { verifyShareMemberSignature } from "../member-auth.js";
import { shareOutboundDestination } from "../outbound-destination.js";
import { parseSharePeerId, sharePeerId } from "../paths.js";
import { getShareSend } from "../sends.js";
import { getShareDocument } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShareByLocalId } from "../store.js";
import { SHARE_FILES_PURPOSE_KIND } from "./destination.js";
import { receivedSendBySet } from "./sends-queries.js";

const SET_ID_IN_PATH = /^\/__files__\/xfer_([a-f0-9]{64})\//;

export type ShareTransferAuthorityDeps = {
  shared: () => SharedInstanceTransfer | null;
  now: () => number;
  /** A test's transport, which goes INTO the outbound guard, never in place of it. */
  fetchImpl?: typeof fetch;
};

function setIdOf(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  try {
    return SET_ID_IN_PATH.exec(new URL(url, "http://local.invalid").pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The share a set's purpose names here, or null when it is not a share set. */
export function shareForPurpose(purpose: TransferPurpose | undefined | null): ShareRecord | null {
  if (purpose?.kind !== SHARE_FILES_PURPOSE_KIND || typeof purpose.ref !== "string") {
    return null;
  }
  try {
    return getShareByLocalId(purpose.ref);
  } catch {
    return null;
  }
}

/** The member a share peer id names on this share's current roster, never this instance. */
export function rosterMemberForPeer(share: ShareRecord, peerId: string): ShareRosterMember | null {
  const parsed = parseSharePeerId(peerId);
  if (!parsed || parsed.shareId !== share.shareId) {
    return null;
  }
  const member = getShareRosterMember(share.localId, parsed.participantId);
  return member && !member.isSelf ? member : null;
}

function statusOf(deps: ShareTransferAuthorityDeps, setId: string) {
  try {
    return deps.shared()?.component.status(setId) ?? null;
  } catch {
    return null;
  }
}

export function createShareTransferAuthority(deps: ShareTransferAuthorityDeps) {
  function claimsRequest(req: IncomingMessage): boolean {
    const setId = setIdOf(req.url);
    const status = setId ? statusOf(deps, setId) : null;
    return status?.direction === "outbound" && status.purpose.kind === SHARE_FILES_PURPOSE_KIND;
  }

  async function verifyRequest(
    req: IncomingMessage,
    body: Buffer | null,
  ): Promise<{ ok: true; peerId: string } | { ok: false }> {
    const setId = setIdOf(req.url);
    const status = setId ? statusOf(deps, setId) : null;
    const share = status?.direction === "outbound" ? shareForPurpose(status.purpose) : null;
    const arrived = resolveA2aRequestUrl(req);
    if (!share || !arrived.ok) {
      return { ok: false };
    }
    const verified = await verifyShareMemberSignature({
      shareId: share.shareId,
      method: (req.method ?? "GET").toUpperCase(),
      url: arrived.url,
      headers: req.headers,
      body: body ?? "",
      expectedOrigin: arrived.origin,
      now: deps.now,
    });
    if (!verified.ok || !verified.sender || verified.share.localId !== share.localId) {
      return { ok: false };
    }
    return { ok: true, peerId: sharePeerId(share.shareId, verified.sender.participantId) };
  }

  async function mayServe(q: { peerId: string; setId: string; purpose: TransferPurpose }): Promise<boolean> {
    try {
      const share = shareForPurpose(q.purpose);
      if (!share || !isShareLive(share, deps.now())) {
        return false;
      }
      if (!rosterMemberForPeer(share, q.peerId) || !share.selfParticipantId) {
        return false;
      }
      const sendId = statusOf(deps, q.setId)?.ref;
      const send = sendId ? getShareSend(share.localId, share.selfParticipantId, sendId) : null;
      if (!send) {
        return false;
      }
      return getShareDocument(share.localId, send.filename)?.state === "on";
    } catch {
      // A store that cannot be read is not a yes.
      return false;
    }
  }

  function refuseLocally(reason: "revoked" | "unauthorized" | "invalid_offer"): never {
    throw new TransferFetchRefusal(reason);
  }

  async function signedFetch(peerId: string, url: string, init: TransferFetchInit): Promise<Response> {
    const setId = setIdOf(url);
    const status = setId ? statusOf(deps, setId) : null;
    const share = status?.direction === "inbound" ? shareForPurpose(status.purpose) : null;
    if (!share || !setId || !isShareLive(share, deps.now())) {
      return refuseLocally("revoked");
    }
    const member = rosterMemberForPeer(share, peerId);
    const send = receivedSendBySet(share.localId, setId);
    if (!member || !send || send.senderParticipantId !== member.participantId) {
      return refuseLocally("unauthorized");
    }
    const origin = normalizeA2aOrigin(member.address);
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return refuseLocally("invalid_offer");
    }
    if (!origin || normalizeA2aOrigin(target.origin) !== origin) {
      return refuseLocally("invalid_offer");
    }
    if (target.protocol !== "https:" && !isA2aTwoInstanceTestMode()) {
      return refuseLocally("invalid_offer");
    }
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      // This instance cannot sign: not the member's fault, and a person may repair it. Retryable.
      throw new Error("a2a_identity_unavailable");
    }
    const signed = createA2aSignedFetch({
      identity: identity.identity,
      destination: shareOutboundDestination(origin),
      caps: a2aTransferFetchCaps(init),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    try {
      return await signed(url, {
        method: init.method,
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body ? { body: new Uint8Array(init.body) } : {}),
        signal: init.signal,
      });
    } catch (error) {
      if (error instanceof A2aOutboundBlockedError) {
        return refuseLocally("unauthorized");
      }
      throw error;
    }
  }

  return { claimsRequest, verifyRequest, mayServe, signedFetch };
}
