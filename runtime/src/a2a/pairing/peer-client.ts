/**
 * Talking to the other instance during a pairing, and the wire shapes both
 * sides agree on.
 *
 * Two calls and no more. `request` hands the owner our public key and a
 * COMMITMENT to the code our human will read out; `status` asks whether a
 * person over there has approved yet. Neither carries a code, and the owner
 * never sends us one -- it only ever says yes or not yet.
 *
 * SELF-CERTIFYING, DELIBERATELY. At first contact neither side knows the
 * other's key, so each presents its key in the body and signs the request with
 * it, and the receiver checks that the key id in the signature matches the key
 * in the body. That proves possession of the key being presented, which is all
 * it can prove and all it needs to: it says nothing about WHO holds it. The
 * human code is what turns a proved key into an identity somebody vouched for.
 *
 * The transport is an interface so the pairing logic can be driven without a
 * server. The HTTP one signs with the RFC 9421 profile through the shared
 * signed fetch, so a pairing request is authenticated the same way every later
 * request will be.
 */

import {
  A2A_PAIRING_WIRE_VERSION,
  isSupportedA2aPairingWireVersion,
} from "../contract.js";
import { createA2aSignedFetch } from "../signed-fetch.js";
import type { A2aInstanceIdentity } from "../identity.js";

/** Where a published agent lives: the instance's origin and its id there. */
export type A2aPeerTarget = {
  /** `https://host[:port]`, normalised. */
  origin: string;
  /** The agent id on the HOST. Never becomes our local id. */
  hostAgentId: string;
};

export const A2A_HTTP_ROUTE_PREFIX = "/__a2a__";

/** Where a peer's pairing endpoints are, given its origin. */
export function a2aPairingRequestUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/request`;
}

export function a2aPairingStatusUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/status`;
}

export function a2aPairingRevealUrl(origin: string): string {
  return `${origin}${A2A_HTTP_ROUTE_PREFIX}/pair/reveal`;
}

/** The URL an operator sends to the other person. */
export function a2aShareUrl(params: { origin: string; hostAgentId: string }): string {
  return `${params.origin}${A2A_HTTP_ROUTE_PREFIX}/agent/${encodeURIComponent(params.hostAgentId)}`;
}

/**
 * Read a share URL back into a target.
 *
 * Tolerant of what a person actually pastes: a trailing slash, a query string,
 * the agent card path appended by a browser. Returns null rather than guessing
 * when there is no agent id in it, because pairing with the wrong agent is
 * worse than being asked to paste the link again.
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
  const hostAgentId = marker >= 0 && segments[marker + 1] === "agent" ? segments[marker + 2] : undefined;
  if (!hostAgentId) {
    return null;
  }
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
  return {
    origin: `${url.protocol}//${url.hostname.toLowerCase()}${port}`,
    hostAgentId: decodeURIComponent(hostAgentId),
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
  /** What the requester calls itself. Advisory; the owner may rename it. */
  label?: string;
  /** The published agent being asked for. */
  hostAgentId: string;
  /**
   * The exchange's salt, and the HKDF salt the code is derived with. Not a
   * secret: it is here so one table of hashes cannot cover every pairing.
   */
  codeSalt: string;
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
   * It is in the SIGNED request body and in the key-binding transcript, so it
   * cannot be swapped in flight: an address substituted between the two
   * instances changes the code one side derives and the two people read out
   * strings that do not match.
   *
   * ABSENT IS A REAL ANSWER, not a failure. An instance with no configured
   * public URL cannot be called back, and it can still hold a conversation,
   * because in-task answers travel on its own outbound exchange. What it loses
   * is the later follow-up, and the owner's person is told so at approval.
   */
  returnOrigin?: string;
  /**
   * A COMMITMENT TO AN EPHEMERAL KEY, not to a code.
   *
   * The requester no longer picks the code: both sides derive it from the
   * exchange, so what crosses here first is a hash of this side's contribution,
   * and the reveal comes after the owner has chosen its own. Without that
   * order the second party could grind its contribution until the code suited
   * it -- see `sas.ts`, and ZRTP and `m.sas.v1` before it.
   */
  sasCommitment: string;
};

export type A2aPairingRequestReply = A2aPairingWireEnvelope & {
  /** The id the OWNER assigned. The requester quotes it when it polls. */
  requestId: string;
  expiresAtMs: number;
  /**
   * The owner's own public key, AS IT PRESENTED IT. The reply is plain JSON and
   * is not signed, so this proves nothing on its own: what proves it is the
   * owner's next signed request, which fails closed against the row we record
   * here. `outgoing.ts` says the same at length, and section 01's handoff
   * carries it as a named limitation.
   */
  peerPublicKey: string;
  hostAgentId: string;
  /** The owner's ephemeral X25519 public key, raw base64url. Half the transcript. */
  ephemeralPublicKey: string;
  /**
   * NO DISPLAY NAME, DELIBERATELY. This reply is the one an unapproved stranger
   * can obtain, so every field in it is a field an unauthenticated caller
   * learns. An agent this instance does not publish answers with exactly these
   * four, so a probe cannot tell a real publication from a decoy; a name would
   * be the tell. The owner sends the display name in the STATUS reply once a
   * person has approved, and the requester takes it then.
   */
};

export type A2aPairingStatusBody = A2aPairingWireEnvelope & {
  publicKey: string;
  /** The owner's id for the request, from the reply above. */
  requestId: string;
  /**
   * WHICH AGENT the caller is asking about, and the answer is about that one.
   *
   * Without it the owner answered from the caller's grants alone, so a peer
   * holding one approval read `approved` for every other agent it asked after.
   * The requester knows the id: it is in the reply to its own request and on
   * the publication row it keeps.
   */
  hostAgentId: string;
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
  displayName?: string;
};

/** The requester's contribution, once the owner's is in hand. */
export type A2aPairingRevealBody = A2aPairingWireEnvelope & {
  publicKey: string;
  /** The owner's id for this request. */
  requestId: string;
  hostAgentId: string;
  /** The key the commitment in the request was over. */
  ephemeralPublicKey: string;
};

export type A2aPairingRevealReply = A2aPairingWireEnvelope & {
  /** `waiting` once both contributions are in and a person has to act. */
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
  | "unsupported_wire_version";

export type A2aPeerCallResult<TReply> =
  | { ok: true; reply: TReply }
  | { ok: false; reason: A2aPeerCallFailure; detail?: string };

export type A2aPeerPairingTransport = {
  requestPairing(
    target: A2aPeerTarget,
    body: A2aPairingRequestBody,
  ): Promise<A2aPeerCallResult<A2aPairingRequestReply>>;
  revealPairing(
    target: A2aPeerTarget,
    body: A2aPairingRevealBody,
  ): Promise<A2aPeerCallResult<A2aPairingRevealReply>>;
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
  const text = await response.text().catch(() => "");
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
 */
export function createHttpA2aPeerPairingTransport(params: {
  identity: Pick<A2aInstanceIdentity, "keyId" | "privateKeyPem">;
  fetchImpl?: typeof fetch;
}): A2aPeerPairingTransport {
  const signedFetch = createA2aSignedFetch({
    identity: params.identity,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });
  return {
    requestPairing: async (target, body) =>
      await postSigned<A2aPairingRequestReply>({
        fetchImpl: signedFetch,
        url: a2aPairingRequestUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
    revealPairing: async (target, body) =>
      await postSigned<A2aPairingRevealReply>({
        fetchImpl: signedFetch,
        url: a2aPairingRevealUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
    pollPairing: async (target, body) =>
      await postSigned<A2aPairingStatusReply>({
        fetchImpl: signedFetch,
        url: a2aPairingStatusUrl(target.origin),
        body: { ...body, v: A2A_PAIRING_WIRE_VERSION },
      }),
  };
}
