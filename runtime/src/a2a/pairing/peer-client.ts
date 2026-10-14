/**
 * Talking to the other instance during a pairing, and the wire shapes both
 * sides agree on.
 *
 * Three calls and no more. `request` hands the owner our public key and names
 * the share; `prove` hands it our PROOF that we hold the secret our person is
 * about to copy to theirs; `status` asks whether a person over there has
 * entered it yet, and an `approved` answer carries the owner's proof in return.
 * None of them carries the secret in any form, and the owner never sends us one.
 *
 * SELF-CERTIFYING, DELIBERATELY. At first contact neither side knows the
 * other's key, so each presents its key in the body and signs the request with
 * it, and the receiver checks that the key id in the signature matches the key
 * in the body. That proves possession of the key being presented, which is all
 * it can prove and all it needs to: it says nothing about WHO holds it. The
 * copied secret is what turns a proved key into the key of the installation
 * somebody's friend really runs (`proof.ts`).
 *
 * The transport is an interface so the pairing logic can be driven without a
 * server. The HTTP one signs with the RFC 9421 profile through the shared
 * signed fetch, so a pairing request is authenticated the same way every later
 * request will be.
 */

import { A2A_JSON_ANSWER, A2aWrongAnswerError, refuseA2aWrongAnswer } from "../answer-media-type.js";
import { A2A_PAIRING_WIRE_VERSION, isSupportedA2aPairingWireVersion } from "../contract.js";
import type { A2aInstanceIdentity } from "../identity.js";
import { A2A_OUTBOUND_CAPS, A2aOutboundBlockedError, A2aOutboundCapError } from "../outbound-fetch.js";
import { createA2aSignedFetch } from "../signed-fetch.js";

/**
 * Where a published agent lives, as the person who pasted the link knows it.
 *
 * THE TOKEN, NOT THE AGENT ID. A share link used to name the agent, so the
 * target was an origin and an id; it now carries an unguessable token
 * (`../share-token.ts`), so the target is an origin and that token, and the
 * host's own id for the agent is something this instance learns from the reply
 * and the spoken code binds. Nothing addressed by a token is guessable, which
 * is what lets the card at the end of it carry a name and a face at all.
 */
export type A2aPeerTarget = {
  /** `https://host[:port]`, normalised. */
  origin: string;
  /** The share token, as pasted. A secret: never logged, never a filename. */
  shareToken: string;
};

export const A2A_HTTP_ROUTE_PREFIX = "/__a2a__";

/** The path segment the share card and its picture live under. */
export const A2A_SHARE_ROUTE_SEGMENT = "share";

/** Where a peer's pairing endpoints are, given its origin. */
export function a2aPairingRequestUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/request`;
}

export function a2aPairingStatusUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/status`;
}

export function a2aPairingProveUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/prove`;
}

/** The URL an operator sends to the other person. */
export function a2aShareUrl(params: { origin: string; shareToken: string }): string {
  return `${params.origin}${A2A_HTTP_ROUTE_PREFIX}/${A2A_SHARE_ROUTE_SEGMENT}/${encodeURIComponent(params.shareToken)}`;
}

/**
 * The card behind a share link, which is the share URL itself.
 *
 * One path for the human-facing link and the machine-readable card, because a
 * person who pastes the link into a browser should see the same thing the
 * importing runtime sees rather than a 404 -- and because a second path would
 * be a second thing to keep in step.
 */
export function a2aShareCardUrl(params: { origin: string; shareToken: string }): string {
  return a2aShareUrl(params);
}

/**
 * Where the picture behind a card is fetched from.
 *
 * DERIVED, NEVER SUPPLIED. The card says whether there is a picture and says
 * nothing about where; the importing side builds this from the origin its own
 * person pasted. So no destination in this feature ever comes from a peer, and
 * there is no peer-supplied URL to validate, redirect-check or get wrong later.
 */
export function a2aSharePictureUrl(params: { origin: string; shareToken: string }): string {
  return `${a2aShareUrl(params)}/picture`;
}

/**
 * The A2A PROTOCOL endpoint for one of a host's agents.
 *
 * Where JSON-RPC goes, and where `{02t}`'s deliberately blank protocol card is
 * served. It still names the agent id, and that is correct: by the time
 * anything calls it there is a grant, the caller is authenticated, and the id
 * is no longer a secret to that caller. What moved to a token is the link a
 * STRANGER might hold.
 */
export function a2aProtocolUrl(params: { origin: string; hostAgentId: string }): string {
  return `${params.origin}${A2A_HTTP_ROUTE_PREFIX}/agent/${encodeURIComponent(params.hostAgentId)}`;
}

/**
 * Read a share URL back into a target.
 *
 * Tolerant of what a person actually pastes: a trailing slash, a query string,
 * the `/picture` suffix a browser may have been left on. Returns null rather
 * than guessing when there is no token in it, because pairing with the wrong
 * thing is worse than being asked to paste the link again.
 *
 * The token's SHAPE is not checked here. A link whose token was mistyped should
 * reach the other instance and be answered exactly as any unknown token is,
 * rather than being told locally that it is malformed -- that difference is
 * something only this side would know, and it is the beginning of an oracle.
 */
export function parseA2aShareUrl(raw: string): A2aPeerTarget | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const marker = segments.indexOf(A2A_HTTP_ROUTE_PREFIX.replaceAll("/", ""));
  const shareToken = marker >= 0 && segments[marker + 1] === A2A_SHARE_ROUTE_SEGMENT ? segments[marker + 2] : undefined;
  if (!shareToken) {
    return null;
  }
  // A MALFORMED PERCENT ESCAPE IS A BAD LINK, NOT A CRASH. `%zz`, or a truncated
  // `%E0%A4%A`, makes `decodeURIComponent` throw a `URIError` -- and this
  // function is called from `a2a.share.preview`, from `a2a.pair.request` and
  // from the management tool's `request` action, so an unguarded throw comes
  // out of the RPC as "URI malformed" rather than as `bad_url`. That is word
  // for word the failure shape the key-binding review raised D4 to close, and
  // a half-encoded paste is ordinary when a link arrives through a chat app.
  // `http/share-route.ts` already guards the same input on the way in.
  let decodedToken: string;
  try {
    decodedToken = decodeURIComponent(shareToken);
  } catch {
    return null;
  }
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
  return {
    origin: `${url.protocol}//${url.hostname.toLowerCase()}${port}`,
    shareToken: decodedToken,
  };
}

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

/** Every pairing body and reply carries the wire version. See the contract. */
export type A2aPairingWireEnvelope = { v: number };

export type A2aPairingRequestBody = A2aPairingWireEnvelope & {
  /** The requester's raw Ed25519 public key, base64url. Proved by the signature. */
  publicKey: string;
  /**
   * NOT SENT, AND IGNORED WHEN AN OLDER ASKER STILL SENDS IT.
   *
   * It carried the asking person's own name for the OTHER instance, and the
   * owner stored it as the name of the asking one, so two instances paired
   * both ways ended up calling each other by the same word ("Test" on the two
   * test instances, 2026-09-22). The owner names an unlabelled connection by
   * the host it calls back, and its person can rename it.
   */
  label?: never;
  /**
   * THE SHARE TOKEN, exactly as the requester's person pasted it.
   *
   * It replaced `hostAgentId` when the share link stopped naming the agent
   * (pairing wire 3). It is signed here and its hash is in the transcript both
   * proofs are over, so two people agreeing on a secret are agreeing about the
   * same publication.
   *
   * The owner resolves it to a publication. An unknown or rotated token is
   * answered by the decoy, exactly as an unpublished agent id used to be.
   */
  shareToken: string;
  /**
   * WHERE THIS INSTANCE CAN BE CALLED BACK, as `https://host[:port]`.
   *
   * Answers within a task come back on the requester's own outbound exchange
   * and need no address at all. A PROACTIVE message from the hosting side --
   * its person speaking later, its agent following up after a task ended --
   * needs the host to call the importer, and until now the host had no address
   * for it and the importer had no way to authorise the call.
   * `docs/conversations.md` specified it ("both instances can act as A2A
   * clients and servers, with an authenticated return destination resolving to
   * the existing mapped chat ... disclosed in the same human approval") and it
   * was never built.
   *
   * It is in the SIGNED request body and in the transcript both proofs are
   * over, so it cannot be swapped in flight: an address substituted between the
   * two instances makes the owner rebuild a transcript the asking side never
   * proved over, and the friend's correct secret is refused.
   *
   * ABSENT IS A REAL ANSWER, not a failure. An instance with no configured
   * public URL cannot be called back, and it can still hold a conversation,
   * because in-task answers travel on its own outbound exchange. What it loses
   * is the later follow-up, and the owner's person is told so at approval.
   */
  returnOrigin?: string;
  /**
   * NOTHING DERIVED FROM THE SECRET IS HERE. The asking side's proof needs the
   * owner's request id and the owner's key as this side sees it, which are in
   * the reply to this call, so it travels on the next one (`pair/prove`). The
   * commitment, the salt and the ephemeral key of wires 2 and 3 are gone with
   * the short authenticated string.
   */
};

export type A2aPairingRequestReply = A2aPairingWireEnvelope & {
  /** The id the OWNER assigned. The requester quotes it when it polls. */
  requestId: string;
  expiresAtMs: number;
  /**
   * The owner's own public key, AS IT PRESENTED IT. The reply is plain JSON and
   * is not signed, so this proves nothing on its own. What proves it is the
   * owner's PROOF on an approved status reply: a MAC under the secret our
   * person copied to theirs, over a transcript naming exactly this key. Whatever
   * substituted it cannot make that MAC, and nothing is imported without it.
   */
  peerPublicKey: string;
  /**
   * The owner's own id for the agent behind the token.
   *
   * Taken on the requester's side without a local check, because there is
   * nothing local to check it against any more -- and it does not need one: it
   * is in the transcript, so a reply that names another agent makes the two
   * sides prove over different transcripts and the friend's correct secret is
   * refused. The requester builds the PROTOCOL endpoint from it and the pasted
   * origin.
   */
  hostAgentId: string;
  /**
   * NO DISPLAY NAME, DELIBERATELY. This reply is the one an unapproved stranger
   * can obtain, so every field in it is a field an unauthenticated caller
   * learns. A token this instance does not know answers with exactly these
   * four, so a probe cannot tell a real publication from a decoy; a name would
   * be the tell. The name, the description and the picture come from the share
   * card, which the requester fetches once the pairing is proved.
   */
};

export type A2aPairingStatusBody = A2aPairingWireEnvelope & {
  publicKey: string;
  /** The owner's id for the request, from the reply above. */
  requestId: string;
  /**
   * WHICH PUBLICATION the caller is asking about, and the answer is about that
   * one.
   *
   * Without it the owner answered from the caller's grants alone, so a peer
   * holding one approval read `approved` for every other agent it asked after.
   * It is the share token now rather than the agent id, for the same reason the
   * request body carries one: the token is what the caller was given and what
   * the code bound, and it is what the owner can resolve without a caller
   * naming one of its internal ids.
   */
  shareToken: string;
};

export type A2aPairingStatusReply = A2aPairingWireEnvelope & {
  /**
   * `unknown` covers an id that never existed, one that expired and one whose
   * attempts ran out: the owner does not tell a caller which, and neither does
   * this type.
   */
  state: "pending" | "approved" | "unknown";
  peerPublicKey: string;
  hostAgentId: string;
  /**
   * THE OWNER'S PROOF OF KNOWLEDGE, with `approved` and only then.
   *
   * What makes `approved` mean anything. The asking side verifies it with the
   * secret it minted, over the pairing as IT sees it, before it so much as
   * reports the approval; an `approved` without one, or with one that does not
   * verify, is refused and counted and imports nothing. Absent on an approval
   * whose pending row has expired: the grant is real, and a requester that has
   * not fetched the proof by then pairs again.
   */
  proof?: string;
  /**
   * NO DISPLAY NAME ANY MORE, AND ONE OWNER INSTEAD OF TWO. It used to arrive
   * here, on the one reply an approved peer could get it from. The share card
   * at `/__a2a__/share/<token>` is now the single place a name, a description
   * and a picture come from, fetched by the runtime through the outbound guard
   * and refreshed on a fresh pairing, so a second channel for one of those
   * three facts would be a second owner -- and this one could never carry the
   * other two.
   */
};

/**
 * The asking side's proof of knowledge, once the owner's reply is in hand.
 *
 * A separate call because the transcript it is over names the owner's request
 * id and the owner's key as this side sees it, and both arrive in the reply to
 * `pair/request`.
 */
export type A2aPairingProveBody = A2aPairingWireEnvelope & {
  publicKey: string;
  /** The owner's id for this request. */
  requestId: string;
  /** The share token this exchange is for, as pasted. */
  shareToken: string;
  /** `proof.ts`: HMAC-SHA256 under the copied secret, base64url. Never the secret. */
  proof: string;
};

export type A2aPairingProveReply = A2aPairingWireEnvelope & {
  /** `waiting` once the proof is kept and a person has to act. */
  state: "waiting" | "unknown";
};

export type A2aPeerCallFailure =
  /** Could not reach the peer at all. */
  | "unreachable"
  /** Reached it and it refused. */
  | "refused"
  /** Reached it and could not make sense of the answer. */
  | "malformed_reply"
  /** Reached it and it speaks a pairing wire this build does not. */
  | "unsupported_wire_version"
  /**
   * NOTHING WAS REACHED: the outbound guard would not call that address.
   *
   * Its own failure rather than `unreachable`, because the two are opposite
   * facts and an operator acts on them differently -- one says the other
   * instance is down, this one says this instance will not make the call. It is
   * what a private, loopback, link-local or metadata destination gets when
   * nobody vouched for it, which is every link that arrives through the
   * `a2a_connections` tool.
   */
  | "destination_not_allowed";

export type A2aPeerCallResult<TReply> =
  | { ok: true; reply: TReply }
  | { ok: false; reason: A2aPeerCallFailure; detail?: string };

export type A2aPeerPairingTransport = {
  requestPairing(
    target: A2aPeerTarget,
    body: A2aPairingRequestBody,
  ): Promise<A2aPeerCallResult<A2aPairingRequestReply>>;
  provePairing(target: A2aPeerTarget, body: A2aPairingProveBody): Promise<A2aPeerCallResult<A2aPairingProveReply>>;
  pollPairing(target: A2aPeerTarget, body: A2aPairingStatusBody): Promise<A2aPeerCallResult<A2aPairingStatusReply>>;
};

// ---------------------------------------------------------------------------
// The HTTP transport
// ---------------------------------------------------------------------------

async function postSigned<TReply>(params: {
  fetchImpl: typeof fetch;
  url: string;
  body: unknown;
}): Promise<A2aPeerCallResult<TReply>> {
  let response: Response;
  try {
    response = await params.fetchImpl(params.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params.body),
    });
  } catch (error) {
    if (error instanceof A2aOutboundBlockedError) {
      // No socket was opened. The message is the same sentence for every
      // address, so nothing about this instance's network travels with it.
      return { ok: false, reason: "destination_not_allowed", detail: error.message };
    }
    if (error instanceof A2aOutboundCapError) {
      // It answered, and the answer broke a cap. That is the peer's doing, so
      // it reads as a refusal rather than as this instance being unreachable.
      return { ok: false, reason: "refused", detail: error.message };
    }
    // Node wraps a connection failure as a bare "fetch failed"; the cause is
    // the only part that says what actually happened, and an operator reading
    // "peer_refused: fetch failed" has nothing to act on.
    const cause = (error as { cause?: unknown })?.cause;
    // `String(cause)` on an object is "[object Object]", which is worse than
    // nothing: an operator reads the detail and learns less than the bare
    // message would have told them.
    const causeText =
      cause instanceof Error ? `: ${cause.message}` : typeof cause === "string" && cause ? `: ${cause}` : "";
    return { ok: false, reason: "unreachable", detail: `${(error as Error).message}${causeText}` };
  }
  // A 200 THAT IS NOT JSON IS THE OTHER INSTANCE RESTARTING, NOT A BAD REPLY.
  // Its reverse proxy answers every path with the single-page app's index while
  // the container is recreated, pairing's own POSTs included; this was measured
  // on the second instance in this round. Without this the body below fails to
  // parse and the operator is told `malformed_reply` -- which reads as "that is
  // not a Player One instance" -- with 200 bytes of somebody's HTML quoted at them,
  // for a window one restart wide. `unreachable` is the honest answer and the
  // one they can act on by trying again.
  //
  // Through the one owner, which judges a 2xx and nothing else: a 4xx from a
  // proxy still has its body read below, because on that path the body is the
  // peer's own reason and is the most useful thing an operator gets.
  try {
    refuseA2aWrongAnswer(response, [A2A_JSON_ANSWER]);
  } catch (error) {
    if (error instanceof A2aWrongAnswerError) {
      return { ok: false, reason: "unreachable", detail: error.message };
    }
    throw error;
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    // The caps are enforced on the BODY, so an oversized or stalled answer
    // surfaces here rather than at the call. Swallowing it left `refused` for a
    // peer that had in fact answered, and `malformed_reply` for one that broke
    // a cap -- both of which read as the wrong instance's fault.
    if (error instanceof A2aOutboundCapError) {
      return { ok: false, reason: "refused", detail: error.message };
    }
    text = "";
  }
  if (!response.ok) {
    // The peer's own reason, when it gave one, is more useful to an operator
    // than the status code, so it travels rather than being flattened.
    return { ok: false, reason: "refused", detail: text.slice(0, 500) || `HTTP ${response.status}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed_reply", detail: text.slice(0, 200) };
  }
  // A reply from a build that does not speak this wire is refused HERE, once,
  // rather than read field by field by callers that assume what is in it.
  const version = (parsed as { v?: unknown } | null)?.v;
  if (!isSupportedA2aPairingWireVersion(version)) {
    return {
      ok: false,
      reason: "unsupported_wire_version",
      detail: `the other instance answered pairing wire ${String(version)}; this one speaks ${A2A_PAIRING_WIRE_VERSION}`,
    };
  }
  return { ok: true, reply: parsed as TReply };
}

/**
 * The real transport: every call signed with this instance's key through the
 * shared signed fetch, so a pairing request is authenticated exactly the way
 * every later request will be and there is no unsigned first hop.
 *
 * AND EVERY CALL IS PINNED TO THE TARGET'S OWN ORIGIN. The signed fetch is
 * built per call rather than once, because the destination is half of what the
 * guard is given and a transport that carried one fetch for every target would
 * be pinned to whichever origin it saw first -- or, worse, to none.
 */
export function createHttpA2aPeerPairingTransport(params: {
  identity: Pick<A2aInstanceIdentity, "keyId" | "privateKeyPem">;
  /**
   * TRUE only for a connection a PERSON is driving, and the caller says so.
   *
   * The gateway knows it from the connection's client mode; the
   * `a2a_connections` tool passes false, always, because its URL comes from the
   * model. It is what decides whether a literal loopback or private address may
   * be reached at all, so inferring it from the URL's shape -- the one thing an
   * attacker chooses -- would be inferring the answer from the question.
   */
  personApprovedOrigin: boolean;
  fetchImpl?: typeof fetch;
}): A2aPeerPairingTransport {
  const signedFetchFor = (target: A2aPeerTarget): typeof fetch =>
    createA2aSignedFetch({
      identity: params.identity,
      destination: { origin: target.origin, personApprovedOrigin: params.personApprovedOrigin },
      caps: A2A_OUTBOUND_CAPS.pairing,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
  return {
    requestPairing: async (target, body) =>
      await postSigned<A2aPairingRequestReply>({
        fetchImpl: signedFetchFor(target),
        url: a2aPairingRequestUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
    provePairing: async (target, body) =>
      await postSigned<A2aPairingProveReply>({
        fetchImpl: signedFetchFor(target),
        url: a2aPairingProveUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
    pollPairing: async (target, body) =>
      await postSigned<A2aPairingStatusReply>({
        fetchImpl: signedFetchFor(target),
        url: a2aPairingStatusUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
  };
}
