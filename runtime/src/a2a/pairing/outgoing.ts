/**
 * The REQUESTER's half of a pairing: we paste a URL somebody sent and ask.
 *
 * `docs/access.md` steps 2, 3 and 5. The operator has a URL and nothing else,
 * and that is all they should need: the runtimes exchange keys and prove
 * possession from there. We mint a code, commit to it, send the commitment, and
 * hold the code for our own human to read out. When the other person has
 * approved, we claim, and only then does an imported agent appear in the
 * roster.
 *
 * Three refusals worth naming. The URL must parse to a published agent, or we
 * would be pairing with whatever the paste happened to be. The peer must not
 * be us: self-sharing is one owner's two instances, and an instance importing
 * its own publication is a loop. And reading the code is refused to anything
 * that is not an authenticated person, whatever scopes its session carries --
 * a code a model can read has stopped being the thing that makes the other
 * human agree.
 *
 * Claiming is idempotent on the grant, so a retried poll, a double click or a
 * reconnect all land on the registration that already exists.
 */

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { a2aSasCommitment, deriveA2aSasCode, generateA2aSasKeyPair } from "./sas.js";
import {
  A2A_PAIRING_CODE_TTL_MS,
  a2aPairingCodeCommitment,
  generateA2aPairingCodeSalt,
  formatA2aPairingCode,
  generateA2aPairingCode,
} from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
  readA2aPairingRequestCode,
} from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getA2aPeerByKeyId, upsertA2aPeer } from "../store/peers.js";
import {
  getA2aPublishedAgent,
  listA2aPublishedAgents,
  upsertA2aPublishedAgent,
} from "../store/publications.js";
import type { A2aImportedAgent, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "../store/types.js";
import { authorizeA2aPairingConfirmation, authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";
import { parseA2aShareUrl, type A2aPeerPairingTransport } from "./peer-client.js";
import { registerImportedAgent } from "./register-imported.js";

export type A2aStartRequestFailure =
  | "missing_scope"
  /** The paste is not a share URL for a published agent. */
  | "bad_url"
  /** The URL points at this instance. */
  | "self_peer"
  /** We already have a live grant or a live request for it. */
  | "already_requested"
  | "identity_unavailable"
  /** The peer could not be reached, or refused. Its own words travel in `detail`. */
  | "peer_refused";

export type A2aStartRequestResult =
  | { ok: true; request: A2aPairingRequest; peer: A2aPeer; publication: A2aPublishedAgent }
  | {
      ok: false;
      reason: A2aStartRequestFailure;
      scope?: string;
      detail?: string;
      /**
       * On `already_requested`, the pairing that is already live. The page
       * shows THAT code: the owner keeps the first commitment it was sent, so
       * any other code is one the other side can never accept.
       */
      requestId?: string;
    };

/**
 * Start a request from a pasted URL.
 *
 * The code is generated here, stored here and NOT returned: whoever called
 * this may be a tool, and the code belongs to the person. They fetch it from
 * `readOutgoingPairingCode`, which is a separate authenticated call.
 */
export async function startOutgoingPairingRequest(input: {
  url: string;
  label?: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aStartRequestResult> {
  const now = input.now ?? Date.now;

  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }

  const target = parseA2aShareUrl(input.url);
  if (!target) {
    return { ok: false, reason: "bad_url" };
  }

  const self = await ensureSelfA2aPeer(now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable", detail: self.detail };
  }

  // A SECOND PASTE OF THE SAME LINK IS NOT A SECOND PAIRING.
  //
  // The owner dedups on its side and keeps the FIRST commitment it was sent, so
  // a second local row holds a code that can never be accepted -- and every
  // attempt with it costs the owner one of five, which five duplicate pastes
  // spend outright. Neither person can see why: the owner sees a wrong code and
  // the requester reads out the code the page shows them. Caught here, before
  // the network call, on the URL that was pasted, so a double click costs the
  // other instance nothing at all.
  const alreadyLive = findLiveOutgoingRequestForCardUrl(input.url, now);
  if (alreadyLive) {
    return { ok: false, reason: "already_requested", requestId: alreadyLive.requestId };
  }

  // OUR HALF OF THE EXCHANGE, committed to before the owner has shown its own.
  // The code does not exist yet: it is derived below, from both contributions
  // and both long-term keys, which is what makes it mean anything.
  const ephemeral = generateA2aSasKeyPair();
  const codeSalt = generateA2aPairingCodeSalt();
  const sent = await input.transport.requestPairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    codeSalt,
    ...(input.label ? { label: input.label } : {}),
    hostAgentId: target.hostAgentId,
    sasCommitment: a2aSasCommitment(ephemeral.publicKey),
  });
  if (!sent.ok) {
    return { ok: false, reason: "peer_refused", detail: sent.detail };
  }

  // The owner's key as IT presented it, recorded unverified. Be precise about
  // what that is worth: our request was signed, so the owner knows who asked,
  // but the reply is a plain JSON body and nothing here proves the key in it
  // belongs to whoever answered. What proves it is the owner's NEXT signed
  // request to us, which fails closed against this row if the key is wrong.
  // Nothing is granted on the strength of it either: the grant is created only
  // after a person on each side has agreed on a code out of band. The residual
  // exposure is an active MITM inside TLS during the pairing itself, who could
  // substitute this key in both the reply and the later status reply; that is
  // recorded as a known gap rather than papered over, and closing it means the
  // owner signing its replies, which is 02's transport to design.
  // The reply is somebody else's JSON. A missing or non-string key threw out of
  // this function and out of the RPC behind it; it is a refusal, like every
  // other thing a peer can get wrong.
  if (typeof sent.reply.peerPublicKey !== "string" || !sent.reply.peerPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no public key" };
  }
  if (typeof sent.reply.requestId !== "string" || !sent.reply.requestId.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no request id" };
  }
  let peerKeyId: string;
  try {
    peerKeyId = deriveA2aPeerKeyId(sent.reply.peerPublicKey);
  } catch {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent an unreadable public key" };
  }
  if (typeof sent.reply.ephemeralPublicKey !== "string" || !sent.reply.ephemeralPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no contribution to the code" };
  }
  if (peerKeyId === self.peer.keyId) {
    return { ok: false, reason: "self_peer" };
  }
  const peer =
    getA2aPeerByKeyId(peerKeyId) ??
    (await upsertA2aPeer({ publicKey: sent.reply.peerPublicKey, label: input.label, now }));
  // No display name yet: the reply to a request is what a stranger can obtain,
  // so it carries none. The name arrives with the approved status reply, below.
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: sent.reply.hostAgentId,
    cardUrl: input.url,
    now,
  });

  if (
    findLiveA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peer.peerId,
      publicationId: publication.publicationId,
    })
  ) {
    return { ok: false, reason: "already_requested" };
  }
  // The same check again, now that the reply has resolved the publication: two
  // different spellings of one agent's URL reach the same row here and not
  // above.
  const livePending = listA2aPairingRequests({ direction: A2A_OUTGOING_GRANT_DIRECTION, now }).find(
    (candidate) => candidate.publicationId === publication.publicationId,
  );
  if (livePending) {
    return { ok: false, reason: "already_requested", requestId: livePending.requestId };
  }

  // THE CODE, DERIVED. Both long-term key ids are in it, so a peer that
  // substituted a key -- or anything in the middle that did -- derives a
  // different string from the one this side shows its person, and the two
  // people read out codes that do not match.
  let code: string;
  try {
    code = deriveA2aSasCode({
      privateKeyPem: ephemeral.privateKeyPem,
      peerEphemeralPublicKey: sent.reply.ephemeralPublicKey,
      requesterKeyId: self.peer.keyId,
      ownerKeyId: peerKeyId,
      requestId: sent.reply.requestId,
      salt: codeSalt,
    });
  } catch {
    return { ok: false, reason: "peer_refused", detail: "the other instance's contribution was unreadable" };
  }

  // And the reveal, which is what lets the OWNER derive the same code. It is a
  // separate call for the reason ZRTP and m.sas.v1 separate them: revealing
  // before the other side has committed would let it choose the code.
  const revealed = await input.transport.revealPairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    requestId: sent.reply.requestId,
    hostAgentId: sent.reply.hostAgentId,
    ephemeralPublicKey: ephemeral.publicKey,
  });
  if (!revealed.ok) {
    return { ok: false, reason: "peer_refused", detail: revealed.detail };
  }

  const request = await createA2aPairingRequest({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    codeHash: a2aPairingCodeCommitment(code, codeSalt),
    codeSalt,
    // Our own row holds the code: our human has to read it out, possibly
    // minutes later. The owner's row never does.
    code,
    remoteRequestId: sent.reply.requestId,
    expiresAtMs: Math.min(sent.reply.expiresAtMs, now() + A2A_PAIRING_CODE_TTL_MS),
    now,
  });
  await appendA2aPairingNotice({
    kind: "requested",
    requestId: request.requestId,
    peerLabel: peer.label ?? peer.keyId.slice(0, 12),
    agentLabel: publication.displayName ?? publication.hostAgentId,
    direction: "import",
  });
  return { ok: true, request, peer, publication };
}

export type A2aReadCodeResult =
  | { ok: true; requestId: string; code: string; expiresAtMs: number }
  | { ok: false; reason: "human_confirmation_required" | "missing_scope" | "unknown_request"; scope?: string };

/**
 * The code for one of OUR outgoing requests.
 *
 * The only place a code leaves this runtime, and only to an authenticated
 * person. Formatted for reading aloud rather than for copying, because reading
 * it aloud is what it is for.
 *
 * IT IS NO LONGER A SECRET THIS SIDE CHOSE. It is derived from the exchange,
 * so the owner has the same string and the two people are comparing rather than
 * transferring. What a mismatch means has changed with it: it used to be a
 * typo, and it is now a typo OR somebody in the middle, which is what the page
 * should say.
 */
export function readOutgoingPairingCode(input: {
  requestId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): A2aReadCodeResult {
  const authorized = authorizeA2aPairingConfirmation(input.caller);
  if (!authorized.ok) {
    return authorized.reason === "missing_scope"
      ? { ok: false, reason: "missing_scope", scope: authorized.scope }
      : { ok: false, reason: "human_confirmation_required" };
  }
  const request = getA2aPairingRequest(input.requestId, input.now ?? Date.now);
  if (!request || request.direction !== A2A_OUTGOING_GRANT_DIRECTION || !request.holdsCode) {
    return { ok: false, reason: "unknown_request" };
  }
  const code = readA2aPairingRequestCode(request.requestId, input.now ?? Date.now);
  if (!code) {
    return { ok: false, reason: "unknown_request" };
  }
  return {
    ok: true,
    requestId: request.requestId,
    code: formatA2aPairingCode(code),
    expiresAtMs: request.expiresAtMs,
  };
}

export type A2aClaimResult =
  | { ok: true; state: "approved"; imported: A2aImportedAgent; peer: A2aPeer; publication: A2aPublishedAgent }
  | { ok: true; state: "pending" }
  | { ok: false; reason: "missing_scope" | "unknown_request" | "expired" | "peer_refused"; detail?: string };

/**
 * Ask the peer whether a person has approved, and finish the import if so.
 *
 * Safe to call repeatedly. The registration is keyed on the grant, so a second
 * claim returns the roster row the first one made rather than a second row --
 * which is the duplicate-roster defect `docs/access.md` names by hand.
 */
export async function claimOutgoingPairingRequest(input: {
  requestId: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aClaimResult> {
  const now = input.now ?? Date.now;

  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope" };
  }

  const request = getA2aPairingRequest(input.requestId, now);
  if (!request || request.direction !== A2A_OUTGOING_GRANT_DIRECTION || !request.remoteRequestId) {
    return { ok: false, reason: "unknown_request" };
  }
  const publication = getA2aPublishedAgent(request.publicationId);
  const peer = publication ? getA2aPeer(publication.hostPeerId) : null;
  const self = await ensureSelfA2aPeer(now);
  if (!publication || !peer || !self.ok) {
    return { ok: false, reason: "unknown_request" };
  }

  const status = await input.transport.pollPairing(
    { origin: originOf(publication.cardUrl), hostAgentId: publication.hostAgentId },
    {
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: self.peer.publicKey,
      requestId: request.remoteRequestId,
      hostAgentId: publication.hostAgentId,
    },
  );
  if (!status.ok) {
    return { ok: false, reason: "peer_refused", detail: status.detail };
  }
  // DEFAULT-DENY ON THE STATE. It used to test `pending`, then `unknown`, and
  // fall through to the grant-creating branch, so a state value this build does
  // not know -- from a newer instance, or a peer that answers something else
  // entirely -- was treated as APPROVED. Approved is now the only value that
  // reaches the grant.
  if (status.reply.state === "unknown") {
    // Expired, rejected or never there: the owner does not say which, so we do
    // not either. Our own row goes, so the operator can start again cleanly.
    await deleteA2aPairingRequest(request.requestId);
    return { ok: false, reason: "expired" };
  }
  if (status.reply.state !== "approved") {
    return { ok: true, state: "pending" };
  }

  const existingGrant = findLiveA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
  });
  const grant =
    existingGrant ??
    (await createA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
      now,
    }));

  // The owner's display name arrives HERE, in the approved status reply, and
  // not in the reply to the request: that one is obtainable by a stranger, so
  // it carries nothing but the id they already named. This is the first moment
  // a person has agreed to anything, and it is where the roster gets its name.
  const named =
    typeof status.reply.displayName === "string" && status.reply.displayName.trim()
      ? await upsertA2aPublishedAgent({
          hostPeerId: publication.hostPeerId,
          hostAgentId: publication.hostAgentId,
          ...(publication.cardUrl ? { cardUrl: publication.cardUrl } : {}),
          displayName: status.reply.displayName.trim(),
          now,
        })
      : publication;

  const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication: named, now });
  await deleteA2aPairingRequest(request.requestId);
  if (registered.created) {
    await appendA2aPairingNotice({
      kind: "approved",
      grantId: grant.grantId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      agentLabel: named.displayName ?? named.hostAgentId,
      direction: "import",
    });
  }
  return { ok: true, state: "approved", imported: registered.registration, peer, publication: named };
}

/**
 * A live outgoing request for the publication this URL points at, if there is
 * one.
 *
 * Keyed on the stored `cardUrl`, which is the URL the person pasted the first
 * time, so this answers before any network call. A different spelling of the
 * same agent's URL is caught by the second check, after the owner's reply has
 * resolved the publication.
 */
function findLiveOutgoingRequestForCardUrl(url: string, now: () => number): A2aPairingRequest | null {
  const trimmed = url.trim();
  const publicationIds = new Set(
    listA2aPublishedAgents()
      .filter((publication) => publication.cardUrl === trimmed)
      .map((publication) => publication.publicationId),
  );
  if (publicationIds.size === 0) {
    return null;
  }
  return (
    listA2aPairingRequests({ direction: A2A_OUTGOING_GRANT_DIRECTION, now }).find((request) =>
      publicationIds.has(request.publicationId),
    ) ?? null
  );
}

/** The origin a publication was reached at, from the URL we stored for it. */
function originOf(cardUrl: string | undefined): string {
  const parsed = cardUrl ? parseA2aShareUrl(cardUrl) : null;
  return parsed?.origin ?? "";
}
