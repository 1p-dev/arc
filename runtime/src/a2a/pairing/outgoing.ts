/**
 * The REQUESTER's half of a pairing: we paste a URL somebody sent and ask.
 *
 * `docs/access.md` steps 2, 3 and 5, under pairing wire 4. The operator has a
 * URL and nothing else, and that is all they should need. We ask the owner's
 * installation, MINT A SECRET that never leaves this installation over the
 * wire, send the owner a PROOF that we hold it, and keep the secret for our own
 * person to copy to theirs. When the other person has entered it, the owner's
 * status answer carries a proof of its own; we verify that with the secret we
 * minted, and only then does an imported agent appear in the roster.
 *
 * WHAT THAT BUYS, which is the whole reason for wire 4
 * (`planning/a2a-agent-sharing/docs/pairing-security.md`): a link that leads
 * anywhere but the friend's installation CANNOT COMPLETE. Whatever answered it
 * never learns the secret, because our person sends that to their friend and
 * not to the link; so it cannot make the owner's proof; so an `approved` from
 * it is refused, counted, and imports nothing. Under wire 3 the code was
 * derived from the exchange, whatever answered the link always knew it, and an
 * `approved` was taken on the peer's unsigned word.
 *
 * Three refusals worth naming. The URL must parse to a published agent, or we
 * would be pairing with whatever the paste happened to be. The peer must not
 * be us: self-sharing is one owner's two instances, and an instance importing
 * its own publication is a loop. And the code that can be read here is only
 * ever the code of a request THIS instance made: an incoming request's row
 * holds no secret at all, and `readOutgoingPairingCode` refuses its id before
 * looking.
 *
 * POLLING AND CLAIMING ARE TWO THINGS, AND ONE CHECK. Asking the peer whether a
 * person over there has approved is a report; claiming registers the import.
 * Both go through `askPeerAboutRequest`, which is the ONE place an `approved`
 * is believed, and it believes it only with a verified proof. The claim asks
 * the peer again rather than trusting what a poll last saw.
 *
 * WHO MAY CLAIM NO LONGER MATTERS. For a day (2026-09-21, the ruling that
 * entering the code is the only manual step) an agent's claim acted on an
 * unverified `approved` and what stood against a forged link was the tool's
 * wording. The proof closes that by construction: a person, the page on its
 * poll's beat and an agent all finish the same import or none of them does.
 * `../contract.ts` records the history beside `A2A_HUMAN_ONLY_RPC_METHODS`.
 *
 * Claiming is idempotent on the grant, so a double click or a reconnect land on
 * the registration that already exists.
 */

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_CODE_TTL_MS,
  formatA2aPairingSecret,
  generateA2aPairingSecret,
} from "../pairing-code.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { normalizeA2aOrigin } from "../origin.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, findLiveA2aGrant } from "../store/grants.js";
import {
  chargeFailedA2aPairingAttempt,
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
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";
import {
  a2aProtocolUrl,
  parseA2aShareUrl,
  type A2aPeerCallFailure,
  type A2aPeerPairingTransport,
} from "./peer-client.js";
import { A2A_DISPLAY_NAME_MAX_CHARS, readA2aPeerText } from "../peer-text.js";
import { writeA2aSharedAvatar } from "../profile/avatar-store.js";
import { importA2aShareProfileBeforeRegistration } from "../profile/service.js";
import { a2aPairingProof, a2aPairingProofMatches, type A2aPairingProofTranscript } from "./proof.js";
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
  | "peer_refused"
  /**
   * THIS INSTANCE WOULD NOT MAKE THE CALL, and no socket was opened.
   *
   * The outbound guard refused the address: private, loopback, link-local or a
   * cloud metadata endpoint, with nobody who could vouch for it. Every link
   * that arrives through the `a2a_connections` tool is in that position, which
   * is the whole reason the tool cannot be argued into probing this box's
   * neighbours. Separate from `peer_refused` because the two are opposite facts
   * and only one of them is about the other instance.
   */
  | "destination_not_allowed";

export type A2aStartRequestResult =
  | { ok: true; request: A2aPairingRequest; peer: A2aPeer; publication: A2aPublishedAgent }
  | {
      ok: false;
      reason: A2aStartRequestFailure;
      scope?: string;
      detail?: string;
      /**
       * On `already_requested`, the pairing that is already live. The page
       * shows THAT code: it is the one whose proof the owner is holding, and
       * the one this side's person may already have sent.
       */
      requestId?: string;
    };

/**
 * A failed peer call as this module's own vocabulary.
 *
 * The guard's refusal keeps its own name all the way to the operator: it is the
 * one failure here that is about THIS instance rather than the other one, and
 * flattening it into `peer_refused` would send somebody to check a peer that
 * was never called.
 */
function startFailureFor(reason: A2aPeerCallFailure): "destination_not_allowed" | "peer_refused" {
  return reason === "destination_not_allowed" ? "destination_not_allowed" : "peer_refused";
}

/**
 * The pairing as THIS installation sees it, for both proofs.
 *
 * The asking key is our own. The owner key is the one PINNED on the peer row
 * from the first reply, never one a later answer restated. The request id and
 * the agent id are what the owner's reply told us, the token is what our person
 * pasted, and the return address is the one we put in our signed request and
 * kept on our own row. If any of them is not what the real owner holds, the
 * two sides are proving over different transcripts, and that is the design
 * working: the friend's correct secret is refused over there, and nothing
 * verifies here.
 */
function transcriptAsRequesterSeesIt(params: {
  role: A2aPairingProofTranscript["role"];
  self: A2aPeer;
  owner: A2aPeer;
  remoteRequestId: string;
  publication: A2aPublishedAgent;
  returnOrigin: string;
}): A2aPairingProofTranscript {
  return {
    role: params.role,
    wireVersion: A2A_PAIRING_WIRE_VERSION,
    requesterPublicKey: params.self.publicKey,
    ownerPublicKey: params.owner.publicKey,
    requestId: params.remoteRequestId,
    shareToken: params.publication.shareToken ?? "",
    hostAgentId: params.publication.hostAgentId,
    returnOrigin: params.returnOrigin,
  };
}

/**
 * Start a request from a pasted URL.
 *
 * The secret is minted here, stored here and NOT returned: it has one door
 * (`readOutgoingPairingCode`), so that what shows it to a person is one
 * function and what could log it is none.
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
  // A second attempt would mint a second secret and overwrite the proof the
  // owner holds, so the code this side's person has ALREADY SENT would stop
  // working, and every try with it would cost the owner's person one of five.
  // Neither person could see why. Caught here, before the network call, on the
  // URL that was pasted, so a double click costs the other instance nothing at
  // all, and the page shows the code that is already live.
  const alreadyLive = findLiveOutgoingRequestForShareToken(target.shareToken, now);
  if (alreadyLive) {
    return { ok: false, reason: "already_requested", requestId: alreadyLive.requestId };
  }

  // WHERE THE OWNER MAY CALL US BACK, from the same resolver the expected-origin
  // check uses, so the address we hand over is the one we would answer for.
  // Empty when this instance has no configured public URL, which is a real
  // answer rather than a failure: in-task replies come back on our own outbound
  // exchange, so we can hold a conversation and simply cannot be sent a later
  // follow-up. The owner's person is told which of the two it is.
  const returnOrigin = normalizeA2aOrigin(resolveA2aExpectedOrigin()) ?? "";
  const sent = await input.transport.requestPairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    ...(input.label ? { label: input.label } : {}),
    shareToken: target.shareToken,
    ...(returnOrigin ? { returnOrigin } : {}),
  });
  if (!sent.ok) {
    return { ok: false, reason: startFailureFor(sent.reason), detail: sent.detail };
  }

  // The owner's key as IT presented it, recorded unverified. Be precise about
  // what that is worth: our request was signed, so the owner knows who asked,
  // but the reply is a plain JSON body and nothing here proves the key in it
  // belongs to whoever answered. What proves it is the owner's PROOF on an
  // approved status answer: a MAC under the secret minted below, over a
  // transcript that names exactly this key. Whatever substituted it, in the
  // reply or at the link itself, cannot make that MAC, and nothing is granted
  // or imported without it.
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
  // THE AGENT THE OWNER ANSWERED WITH, and there is nothing local to check it
  // against: the link names a token, not an agent.
  //
  // It does not need a local check. The id goes into the transcript beside the
  // token, so a reply that names one agent while the real owner holds another
  // makes the two sides prove over different transcripts, and nothing
  // completes. (The defect that binding replaced was real and measured: pasted
  // `researcher`, imported `admin-bot`.) What is checked here is only that
  // there IS one, because the protocol endpoint is built from it.
  //
  // BOUNDED LIKE EVERY OTHER STRING A PEER SENDS, through the one owner of that
  // rule. It is stored raw, embedded in `cardUrl`, bound into the transcript,
  // rendered in this instance's UI and written into a persisted chat entry a
  // model reads -- so a megabyte of it, or a line of it carrying a newline, has
  // to be refused here. Line breaks are NOT folded: a newline in an id would
  // break the one-line marker exactly as it would in a name.
  const hostAgentId = readA2aPeerText(sent.reply.hostAgentId, A2A_DISPLAY_NAME_MAX_CHARS);
  if (!hostAgentId) {
    return { ok: false, reason: "peer_refused", detail: "the other instance named no agent" };
  }
  // The expiry was the one field the version-skew fix missed. Absent gave
  // `Math.min(undefined, ...)` = NaN, which reached the insert and threw
  // `NOT NULL constraint failed: a2a_pairing_requests.expires_at` out of this
  // function and out of the RPC behind it -- word for word the failure the
  // sibling checks were added to close.
  if (typeof sent.reply.expiresAtMs !== "number" || !Number.isFinite(sent.reply.expiresAtMs)) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no expiry for the request" };
  }
  if (peerKeyId === self.peer.keyId) {
    return { ok: false, reason: "self_peer" };
  }
  const peer =
    getA2aPeerByKeyId(peerKeyId) ??
    (await upsertA2aPeer({ publicKey: sent.reply.peerPublicKey, label: input.label, now }));
  // NO PROFILE YET. The reply to a request is what a stranger can obtain, so it
  // carries no name, no description and no picture; those come from the share
  // card, fetched through the outbound guard, and land on the row when the
  // pairing is proved (`claimOutgoingPairingRequest`) or when the person
  // previews the link before asking.
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId,
    // The PROTOCOL endpoint, built from the origin our person pasted and the id
    // the owner answered with -- which the proofs bind. `cardUrl` is where
    // JSON-RPC goes (`transport/target.ts`), never the share link; the share
    // link is the token beside it, kept so a profile refresh can ask again.
    cardUrl: a2aProtocolUrl({ origin: target.origin, hostAgentId }),
    shareToken: target.shareToken,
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

  // THE SECRET, MINTED HERE AND NEVER SENT. What crosses is the proof below:
  // a MAC under it, over the pairing as we see it. 150 bits, so holding the
  // proof gives whatever answered the link nothing to search
  // (`../pairing-code.ts` holds that floor and says why it must not move).
  const secret = generateA2aPairingSecret();
  let proof: string;
  try {
    proof = a2aPairingProof({
      secret,
      transcript: transcriptAsRequesterSeesIt({
        role: "requester",
        self: self.peer,
        owner: peer,
        remoteRequestId: sent.reply.requestId,
        publication,
        returnOrigin,
      }),
    });
  } catch {
    // A key that has an id and is not 32 bytes of Ed25519. The peer's doing.
    return { ok: false, reason: "peer_refused", detail: "the other instance sent an unreadable public key" };
  }

  const proved = await input.transport.provePairing(target, {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: self.peer.publicKey,
    requestId: sent.reply.requestId,
    shareToken: target.shareToken,
    proof,
  });
  if (!proved.ok) {
    // NOTHING IS KEPT, and nothing needs to be. The secret was shown to nobody,
    // so the next attempt mints another, and the owner keeps the LATEST proof
    // for a request rather than the first. Wire 3 had to carry an ephemeral key
    // across attempts here, because the owner kept the first commitment, and a
    // lost reply was a ten-minute deadlock (the key-binding review's D5).
    return { ok: false, reason: startFailureFor(proved.reason), detail: proved.detail };
  }
  if (proved.reply.state !== "waiting") {
    // The owner has no such request: a link that was replaced, or a token it
    // never published (it answers those like a real one, up to this point).
    // Said now, rather than after our person has sent a secret to somebody for
    // a request that does not exist.
    return {
      ok: false,
      reason: "peer_refused",
      detail: "the other instance has no request waiting for that link: ask for the link again",
    };
  }

  // OUR ROW, holding the secret, because our person has to copy it out,
  // possibly minutes later, and because the owner's proof is checked against
  // it. It exists only once the owner holds our proof, so a row on this side
  // always has a code worth showing. The return address is kept as we SENT it:
  // it is in the transcript, and a public URL reconfigured between the request
  // and the claim must not make an honest owner's proof read as an attack.
  const request = await createA2aPairingRequest({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    code: secret,
    ...(returnOrigin ? { returnOrigin } : {}),
    remoteRequestId: sent.reply.requestId,
    expiresAtMs: Math.min(sent.reply.expiresAtMs, now() + A2A_PAIRING_CODE_TTL_MS),
    now,
  });
  await appendA2aPairingNotice({
    kind: "requested",
    requestId: request.requestId,
    peerLabel: peer.label ?? peer.keyId.slice(0, 12),
    publication,
    direction: "import",
  });
  return { ok: true, request, peer, publication };
}

export type A2aReadCodeResult =
  | { ok: true; requestId: string; code: string; expiresAtMs: number }
  | { ok: false; reason: "missing_scope" | "unknown_request"; scope?: string };

/**
 * The code for one of OUR outgoing requests: the secret this instance minted.
 *
 * The only place it leaves this runtime: to the person on the Connections
 * page, or to this instance's own agent, which shows it to that person in the
 * chat's copy box (operator ruling, 2026-09-21). Management authority, the same
 * as the request that produced it.
 *
 * OUTGOING ONLY, TWICE OVER. The direction is checked before anything is read,
 * so an incoming request's id answers `unknown_request` exactly as an id that
 * never existed does; and the owner's row holds no secret at all, only proofs,
 * so even a read that skipped the check would find nothing to return. An agent
 * that could read the code for a request somebody made of US would be one step
 * from entering it.
 *
 * A PURE READ. It selects and returns: the expiry is whatever was set when the
 * request was made, and wrong guesses are counted on the OWNER's row, which
 * nothing here can touch.
 *
 * IT IS A SECRET, AND THE OTHER INSTALLATION DOES NOT HAVE IT. That is the
 * change from wire 3, whose code both sides derived. This side's person sends
 * it to their friend by a channel they trust, and that act is the whole human
 * part of a pairing: whoever receives it is who gets connected. It is never
 * logged, never in a refusal, never in a notice.
 */
export function readOutgoingPairingCode(input: {
  requestId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): A2aReadCodeResult {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", ...("scope" in authorized ? { scope: authorized.scope } : {}) };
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
    code: formatA2aPairingSecret(code),
    expiresAtMs: request.expiresAtMs,
  };
}

export type A2aPairingProgressFailure =
  | "missing_scope"
  | "unknown_request"
  /** The owner has nothing waiting: expired, rejected, or never there. */
  | "expired"
  /** The peer could not be reached, or refused. Its own words travel in `detail`. */
  | "peer_refused"
  /** The outbound guard would not call that address. No socket was opened. */
  | "destination_not_allowed"
  /**
   * The key this answer carries is not the key the request reply carried.
   *
   * The reply to the request is unsigned, so the key on the peer row is
   * recorded rather than proved -- but it is recorded ONCE, and everything
   * after it has to agree. A status answer naming a different key is either a
   * peer rotating a key nobody approved (`docs/access.md` requires that to fail
   * closed) or somebody in the middle swapping it after the code was derived.
   * Both are the same refusal and both stop here.
   */
  | "peer_key_changed"
  /**
   * THE PEER SAID `approved` AND DID NOT PROVE IT HOLDS OUR SECRET.
   *
   * No proof, or one that does not verify under the secret this instance
   * minted, over the pairing as this instance sees it. A typo cannot cause
   * this: a mistyped secret dies on the owner's side and the owner never says
   * `approved`. So this is what answered the link not being the installation
   * our person's friend entered the secret on -- a forged link, or something in
   * the middle changing what either side sees -- and it is the refusal the
   * whole of pairing wire 4 exists to make. Counted on our row; nothing is
   * imported.
   */
  | "peer_unproven"
  /** The same, for the fifth time: the request is gone, and a person starts again. */
  | "peer_unproven_ended";

export type A2aPollResult =
  | { ok: true; state: "pending" }
  /**
   * They have approved, AND PROVED IT: this is reported only once the owner's
   * proof has verified. NOTHING IS IMPORTED BY THIS: a claim still has to
   * follow, and it asks and verifies again.
   *
   * The peer's display name is deliberately NOT reported here. It is the
   * other side's own text, and before the two people have agreed there is
   * nothing yet to put it on; it arrives with the confirm, on the roster row.
   */
  | { ok: true; state: "approved" }
  | { ok: false; reason: A2aPairingProgressFailure; detail?: string };

export type A2aClaimResult =
  | { ok: true; state: "approved"; imported: A2aImportedAgent; peer: A2aPeer; publication: A2aPublishedAgent }
  | { ok: true; state: "pending" }
  | { ok: false; reason: A2aPairingProgressFailure; detail?: string };

/**
 * What the peer says about one of our outgoing requests, BELIEVED ONLY AS FAR
 * AS IT IS PROVED.
 *
 * THE ONE PLACE AN `approved` IS ACCEPTED, shared by the poll and the claim so
 * that the two cannot disagree about what it means. It means: the answer
 * carries a proof that verifies under the secret this instance minted, over the
 * pairing as this instance sees it (`proof.ts`). Without that, `approved` is a
 * word anybody who answers the link can say, which was the defect. The claim
 * asks again rather than trusting what the poll last saw: a caller-supplied
 * state would be the same defect in a different shape.
 */
async function askPeerAboutRequest(input: {
  requestId: string;
  transport: A2aPeerPairingTransport;
  now: () => number;
}): Promise<
  | {
      ok: true;
      state: "pending" | "approved";
      request: A2aPairingRequest;
      peer: A2aPeer;
      publication: A2aPublishedAgent;
      self: A2aPeer;
    }
  | { ok: false; reason: Exclude<A2aPairingProgressFailure, "missing_scope">; detail?: string }
> {
  const now = input.now;
  const request = getA2aPairingRequest(input.requestId, now);
  // `holdsCode` is the secret the owner's proof is checked against. Every row
  // this side makes has one; a row without is not a pairing this build began.
  if (
    !request ||
    request.direction !== A2A_OUTGOING_GRANT_DIRECTION ||
    !request.remoteRequestId ||
    !request.holdsCode
  ) {
    return { ok: false, reason: "unknown_request" };
  }
  const publication = getA2aPublishedAgent(request.publicationId);
  const peer = publication ? getA2aPeer(publication.hostPeerId) : null;
  const self = await ensureSelfA2aPeer(now);
  if (!publication || !peer || !self.ok) {
    return { ok: false, reason: "unknown_request" };
  }

  if (!publication.shareToken) {
    // A row from before share tokens, or one whose token was never recorded.
    // Nothing to ask about: the owner resolves a status call by token.
    return { ok: false, reason: "unknown_request" };
  }
  const status = await input.transport.pollPairing(
    { origin: originOf(publication.cardUrl), shareToken: publication.shareToken },
    {
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: self.peer.publicKey,
      requestId: request.remoteRequestId,
      shareToken: publication.shareToken,
    },
  );
  if (!status.ok) {
    return { ok: false, reason: startFailureFor(status.reason), detail: status.detail };
  }

  // THE KEY HAS TO BE THE SAME KEY. It was recorded from the reply to our
  // request and our proof was made over THAT key; an answer in a different name
  // is not the peer this pairing is with, whoever it is. Checked before the
  // state is read, so a substituted key cannot even say `approved`. (The proof
  // below does not depend on this: its transcript names the PINNED key, never
  // the one this answer carries. This is the clearer refusal, not the lock.)
  if (typeof status.reply.peerPublicKey !== "string" || !status.reply.peerPublicKey.trim()) {
    return { ok: false, reason: "peer_refused", detail: "the other instance sent no public key" };
  }
  if (status.reply.peerPublicKey !== peer.publicKey) {
    return {
      ok: false,
      reason: "peer_key_changed",
      detail: "the other instance is answering with a different key from the one it started with",
    };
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
    return { ok: true, state: "pending", request, peer, publication, self: self.peer };
  }

  // `approved` IS A CLAIM UNTIL IT IS PROVED. The owner's proof is a MAC under
  // the secret our person copied to theirs, in the owner's role, over this
  // pairing as WE see it: our key, the key we pinned, the request id and agent
  // id we were told, the token our person pasted, the address we sent. Whatever
  // answered a forged link never learnt the secret; a middle on a genuine link
  // made the real owner see different facts; neither can make this. A missing
  // proof, a malformed one and a wrong one are one refusal at one cost.
  const secret = readA2aPairingRequestCode(request.requestId, now);
  const proved =
    secret !== null &&
    a2aPairingProofMatches({
      secret,
      transcript: transcriptAsRequesterSeesIt({
        role: "owner",
        self: self.peer,
        owner: peer,
        remoteRequestId: request.remoteRequestId,
        publication,
        returnOrigin: request.returnOrigin ?? "",
      }),
      proof: status.reply.proof,
    });
  if (!proved) {
    // COUNTED, AND THE REQUEST DIES AFTER A FEW. Not because guessing a 256-bit
    // MAC is a threat, but because a request that is being answered by
    // something that cannot prove itself has nothing good left to wait for,
    // and the page polls on a beat.
    const outcome = await chargeFailedA2aPairingAttempt({ request, maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS });
    return {
      ok: false,
      reason: outcome === "burned" ? "peer_unproven_ended" : "peer_unproven",
      detail:
        "what answered at that link said the code was entered and could not prove it holds the code: it is not the installation the code was entered on, and nothing was imported",
    };
  }
  return { ok: true, state: "approved", request, peer, publication, self: self.peer };
}

/**
 * Ask the peer whether a person over there has approved. IMPORTS NOTHING.
 *
 * This is what the page runs on a beat while a code is on screen. `approved`
 * here means "they entered it, and proved it": the only thing that finishes the
 * import is `claimOutgoingPairingRequest`, which the page now calls on that
 * same beat without waiting for a press.
 */
export async function pollOutgoingPairingRequest(input: {
  requestId: string;
  caller: A2aPairingCaller;
  transport: A2aPeerPairingTransport;
  now?: () => number;
}): Promise<A2aPollResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope" };
  }
  const asked = await askPeerAboutRequest({
    requestId: input.requestId,
    transport: input.transport,
    now: input.now ?? Date.now,
  });
  if (!asked.ok) {
    return { ok: false, reason: asked.reason, ...(asked.detail ? { detail: asked.detail } : {}) };
  }
  return { ok: true, state: asked.state === "approved" ? "approved" : "pending" };
}

/**
 * The other side has entered the code and proved it, and the import is
 * registered.
 *
 * Called by the Connections page on its poll's beat, by a person's press, or by
 * this instance's own agent. WHICH OF THEM NO LONGER MATTERS: nothing is
 * imported unless the owner's answer carries a proof that verifies under the
 * secret this instance minted (`askPeerAboutRequest`), and whatever answered a
 * link that leads somewhere else cannot make one.
 *
 * It asks the peer again rather than trusting what anybody last polled.
 * `pending` imports nothing.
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

  const asked = await askPeerAboutRequest({ requestId: input.requestId, transport: input.transport, now });
  if (!asked.ok) {
    return { ok: false, reason: asked.reason, ...(asked.detail ? { detail: asked.detail } : {}) };
  }
  if (asked.state !== "approved") {
    return { ok: true, state: "pending" };
  }
  const { request, peer, publication, self } = asked;

  const existingGrant = findLiveA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peerId,
    publicationId: publication.publicationId,
  });
  const grant =
    existingGrant ??
    (await createA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: "active",
      // What we told them, kept on our own side of the pairing, from the row
      // that kept it as it was SENT. The column holds the REQUESTING side's
      // address in both directions, and here we are the requester: this is the
      // record of the address the owner may use to reach us, and the page can
      // show a person what they gave out.
      ...(request.returnOrigin ? { returnOrigin: request.returnOrigin } : {}),
      now,
    }));

  // THE PROFILE ARRIVES HERE, and this is the only moment in a pairing when it
  // does. The pairing is proved in both directions, so the runtime fetches the
  // share card the other operator authored -- its name, its description and its
  // picture -- through the outbound guard, keeps the picture locally and puts
  // the words on the publication row. It is deliberately NOT on the status
  // reply any more: that reply is what an approved peer can obtain and it could
  // only ever have carried one of the three facts, which made it a second owner
  // of a name and no owner at all of the rest.
  //
  // A fetch that fails leaves the row as it is and the roster takes the neutral
  // name; section 04's refresh button asks again. Nothing about the grant
  // depends on it, so a peer that cannot be reached here still produces an
  // import a person approved.
  //
  // THE ORDER IS LOAD-BEARING. `registerImportedAgent` writes the agent's
  // config entry from the publication it is handed, so the profile has to be on
  // the row BEFORE it runs or the roster shows the host's internal agent id as
  // the agent's name -- the one thing a share must never do. The picture cannot
  // land in the same step, because the local agent id it is keyed on does not
  // exist until the registration mints it, so it comes back here and is stored
  // after.
  const imported = await importA2aShareProfileBeforeRegistration({ publication });
  const named = imported.ok ? imported.publication : publication;
  const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication: named, now });
  if (imported.ok && imported.picture) {
    await writeA2aSharedAvatar({
      key: registered.registration.localAgentId,
      bytes: imported.picture.bytes,
      type: imported.picture.type,
    });
  }
  await deleteA2aPairingRequest(request.requestId);
  if (registered.created) {
    await appendA2aPairingNotice({
      kind: "approved",
      grantId: grant.grantId,
      peerLabel: peer.label ?? peer.keyId.slice(0, 12),
      publication: named,
      // The roster row, so the card can draw the picture this instance has
      // just imported rather than a nameless strip.
      localAgentId: registered.registration.localAgentId,
      direction: "import",
    });
  }
  return { ok: true, state: "approved", imported: registered.registration, peer, publication: named };
}

/**
 * A live outgoing request for the publication this SHARE TOKEN names, if there
 * is one.
 *
 * Keyed on the token rather than on the pasted string, which is strictly
 * better than the `cardUrl` match it replaced: two spellings of one link (a
 * trailing slash, a query string) now agree before any network call, where
 * before only the second check after the owner's reply caught them.
 */
function findLiveOutgoingRequestForShareToken(shareToken: string, now: () => number): A2aPairingRequest | null {
  const publicationIds = new Set(
    listA2aPublishedAgents()
      .filter((publication) => publication.shareToken === shareToken)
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

/**
 * The origin a publication was reached at, from the URL we stored for it.
 *
 * Through `normalizeA2aOrigin` rather than the share-URL parser it used to use:
 * `cardUrl` is the PROTOCOL endpoint now, and a parser that insists on a share
 * path would answer empty for every row.
 */
function originOf(cardUrl: string | undefined): string {
  return normalizeA2aOrigin(cardUrl) ?? "";
}
