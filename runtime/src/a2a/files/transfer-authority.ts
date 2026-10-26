/**
 * Who a transferred set belongs to, and what that lets another instance do.
 *
 * THE INSTANCE TRANSFER COMPONENT KNOWS A PEER ID AND AN OPAQUE PURPOSE, and
 * nothing about agents, grants or chats (`instance-transfer/README.md`). This is
 * the A2A half of four of its ports, the ones that decide authority and where a
 * request may go: `verifyRequest`, `mayServe`, `signedFetch`, `publicBaseUrl`.
 * The storage ports are `transfer-storage.ts`; the assembly is
 * `instance-transfer-adapter.ts`.
 *
 * ONE QUESTION, ONE OWNER. A set's purpose is the conversation it was offered
 * in, `{ kind: "a2a-conversation", ref: <context key> }`, and
 * `resolveA2aTransferConversation` is the only place that turns it back into a
 * live conversation, its grant and the ONE paired peer on the other end of that
 * grant. Serving asks it (is this signer that peer?) and fetching asks it (which
 * origin may this instance call for that peer?), so the two directions cannot
 * come to disagree about whose set it is.
 *
 * THE COUNTERPARTY IS READ FROM THE GRANT, NEVER FROM THE REQUEST. On a grant a
 * peer holds on OUR agent (incoming) it is the grantee; on a grant WE hold on
 * theirs (outgoing) the grantee is this instance and the counterparty is the
 * publication's host. A public link's grantee is `@open`, which is nobody's
 * peer id and is refused in its own right: a stranger's conversation never
 * carries files (`docs/files.md`, the open endpoint's review).
 *
 * THE DESTINATION IS BUILT FROM THE PEER'S RECORD, NEVER FROM THE URL. The
 * component checks only that an offer's manifest URL is HTTPS with the right
 * path (the component's review, question 7.1), so origin pinning is entirely
 * this module's. An outgoing grant's origin is the card address a person pasted
 * and paired over, and is person-approved. An incoming grant's is the return
 * origin out of the other instance's pairing body, which no person here typed:
 * it is NOT person-approved, exactly as `transport/late-reply-watch.ts` rules
 * for the same column, and read the long comment on `personApprovedOrigin` in
 * `outbound-fetch.ts` before changing either.
 *
 * REUSE. `authenticateA2aPeerRequest` (the authentication half of
 * `authorizeA2aRequest`), `resolveA2aRequestUrl` and `resolveA2aExpectedOrigin`
 * (the origin a peer's signature is checked against, which is NOT the webhook's
 * public address: that owner reads a different variable, and an offer naming it
 * would have every signed fetch refused `wrong_origin`), `createA2aSignedFetch`
 * over the outbound guard, `a2aDownloadCaps`. New mechanism count: zero.
 */

import type { IncomingMessage } from "node:http";
import { A2A_OUTGOING_GRANT_DIRECTION, isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import {
  TransferFetchRefusal,
  type TransferFetchInit,
  type TransferPurpose,
  type TransferRefusalToken,
} from "../../instance-transfer/index.js";
import { resolveA2aExpectedOrigin, resolveA2aRequestUrl } from "../http/request-url.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { normalizeA2aOrigin } from "../origin.js";
import { A2aOutboundBlockedError, type A2aOutboundCaps, type A2aOutboundDestination } from "../outbound-fetch.js";
import { authenticateA2aPeerRequest } from "../service.js";
import { createA2aSignedFetch } from "../signed-fetch.js";
import { getA2aContext } from "../store/contexts.js";
import { a2aGrantReturnOrigin, getA2aGrant } from "../store/grants.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aContext, A2aGrant } from "../store/types.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { a2aDownloadCaps } from "./transfer-contract.js";

/** The `kind` of every purpose this consumer writes. Another consumer's sets are never ours to judge. */
export const A2A_TRANSFER_PURPOSE_KIND = "a2a-conversation";

export function a2aTransferPurpose(contextKey: string): TransferPurpose {
  return { kind: A2A_TRANSFER_PURPOSE_KIND, ref: contextKey };
}

export type A2aTransferConversation = {
  context: A2aContext;
  grant: A2aGrant;
  /** The ONE paired peer on the other end of the grant. Never this instance, never `@open`. */
  counterpartyPeerId: string;
  /** Where this instance may call that peer, or null when no address was ever recorded for it. */
  destination: A2aOutboundDestination | null;
};

/**
 * The live conversation a purpose names, or null.
 *
 * Null is every way of not being entitled at once: another consumer's purpose,
 * a conversation that is gone, deleted or revoked, a grant that is pending or
 * revoked, a public link, and a chain with a row missing. A caller is never
 * told which, because its own answer to a peer must not say either.
 */
export function resolveA2aTransferConversation(purpose: TransferPurpose): A2aTransferConversation | null {
  if (purpose.kind !== A2A_TRANSFER_PURPOSE_KIND) {
    return null;
  }
  const context = getA2aContext(purpose.ref);
  if (!context || context.state !== "active") {
    return null;
  }
  const grant = getA2aGrant(context.grantId);
  if (!grant || !isA2aGrantUsable(grant.state) || isA2aOpenGranteePeerId(grant.granteePeerId)) {
    return null;
  }
  const outgoing = grant.direction === A2A_OUTGOING_GRANT_DIRECTION;
  const publication = outgoing ? getA2aPublishedAgent(grant.publicationId) : null;
  const counterpartyPeerId = outgoing ? publication?.hostPeerId : grant.granteePeerId;
  const peer = counterpartyPeerId ? getA2aPeer(counterpartyPeerId) : null;
  if (!peer || peer.isSelf) {
    return null;
  }
  const origin = outgoing
    ? publication?.cardUrl
      ? normalizeA2aOrigin(publication.cardUrl)
      : null
    : a2aGrantReturnOrigin(grant.grantId);
  return {
    context,
    grant,
    counterpartyPeerId: peer.peerId,
    destination: origin ? { origin, personApprovedOrigin: outgoing ? true : isA2aTwoInstanceTestMode() } : null,
  };
}

/** `mayServe`: asked on EVERY manifest, file, HEAD and receipt request, so a revocation stops a resumed range. */
export async function a2aTransferMayServe(q: { peerId: string; purpose: TransferPurpose }): Promise<boolean> {
  try {
    return resolveA2aTransferConversation(q.purpose)?.counterpartyPeerId === q.peerId;
  } catch {
    // A store that cannot be read is not a yes.
    return false;
  }
}

/**
 * `verifyRequest`: WHO signed this exact request, and nothing about what they may do.
 *
 * A PAIRED peer's key, the origin this instance answers for, a fresh nonce; this
 * instance's own key is refused. It deliberately asks for no publication: a host
 * fetching a set from an importer uses no agent the importer published. What the
 * signer may do is `mayServe`'s, asked by the component after this on every
 * request.
 */
export async function verifyA2aTransferRequest(
  req: IncomingMessage,
  body: Buffer | null,
): Promise<{ ok: true; peerId: string } | { ok: false }> {
  const arrived = resolveA2aRequestUrl(req);
  if (!arrived.ok) {
    return { ok: false };
  }
  const authentication = await authenticateA2aPeerRequest({
    method: (req.method ?? "GET").toUpperCase(),
    url: arrived.url,
    headers: req.headers,
    // A GET carries none, and the profile still binds it.
    body: body ?? "",
    expectedOrigin: arrived.origin,
  });
  return authentication.ok ? { ok: true, peerId: authentication.authenticated.peer.peerId } : { ok: false };
}

/** `publicBaseUrl`: the origin pairing gave our peers, and the one their signatures are checked against. */
export function a2aTransferPublicBaseUrl(): string | null {
  return resolveA2aExpectedOrigin();
}

const SET_ID_IN_PATH = /^\/__files__\/xfer_([a-f0-9]{64})\//;

/** A manifest GET, a HEAD and a receipt POST: a small JSON answer or none. The component reads at most this. */
const A2A_TRANSFER_JSON_CAPS: A2aOutboundCaps = { totalMs: 60_000, maxBytes: 16 * 1024 * 1024 };

/** The read caps a transfer request gets, by what it asks for; shared with every transfer consumer that signs (D2). */
export function a2aTransferFetchCaps(init: TransferFetchInit): A2aOutboundCaps {
  const range = init.method === "GET" ? /^bytes=(\d+)-(\d+)$/.exec(init.headers?.range ?? "") : null;
  if (!range) {
    return A2A_TRANSFER_JSON_CAPS;
  }
  const remaining = Number(range[2]) - Number(range[1]) + 1;
  return Number.isSafeInteger(remaining) && remaining > 0 ? a2aDownloadCaps(remaining) : A2A_TRANSFER_JSON_CAPS;
}

/**
 * A refusal this side decides, in the one form the component reads as FINAL.
 *
 * THE PORT RETURNS A `Response` OR THROWS, and the component reads an ordinary
 * throw as `interrupted`, which it retries. A revoked grant or an address nobody
 * approved is not going to get better on a retry, so it is thrown as the
 * component's own `TransferFetchRefusal`, which is terminal whatever the token's
 * usual retry policy and survives a restart: a manifest refusal fails the set, a
 * file refusal fails that entry, a receipt refusal stops the receipt. No request
 * ever leaves this instance, and no `Response` is made up to say so.
 */
function refuseLocally(reason: TransferRefusalToken): never {
  throw new TransferFetchRefusal(reason);
}

/**
 * `signedFetch`: one signed request to the peer a set belongs to, and nowhere else.
 *
 * `purposeOf` is the component's own record of the set (`status(setId).purpose`),
 * so the destination survives a restart with the row and is never remembered
 * from an offer. Everything is asked afresh on every request: a grant revoked
 * between two ranges stops the second.
 */
export function createA2aTransferSignedFetch(deps: {
  purposeOf: (setId: string) => TransferPurpose | null;
  /** A test's transport. It goes INTO the guard, never in place of it. */
  fetchImpl?: typeof fetch;
}): (peerId: string, url: string, init: TransferFetchInit) => Promise<Response> {
  return async (peerId, url, init) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return refuseLocally("invalid_offer");
    }
    const setId = SET_ID_IN_PATH.exec(target.pathname)?.[1];
    const purpose = setId ? deps.purposeOf(setId) : null;
    const conversation = purpose ? resolveA2aTransferConversation(purpose) : null;
    if (!conversation) {
      return refuseLocally("revoked");
    }
    if (conversation.counterpartyPeerId !== peerId || !conversation.destination) {
      return refuseLocally("unauthorized");
    }
    // Before any request: an offer may name any HTTPS address it likes.
    if (normalizeA2aOrigin(url) !== conversation.destination.origin) {
      return refuseLocally("invalid_offer");
    }
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      // This instance cannot sign. Not the peer's fault, and a person may repair it: retryable.
      throw new Error("a2a_identity_unavailable");
    }
    const signed = createA2aSignedFetch({
      identity: identity.identity,
      destination: conversation.destination,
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
        // The guard will refuse this address every time it is asked.
        return refuseLocally("unauthorized");
      }
      throw error;
    }
  };
}
