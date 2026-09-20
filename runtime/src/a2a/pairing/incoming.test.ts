import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, a2aPairingCodeCommitment } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { findLiveA2aGrant, listA2aGrants } from "../store/grants.js";
import { getA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { deriveA2aPeerKeyId } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import {
  a2aSasCommitment,
  deriveA2aSasCode,
  generateA2aSasKeyPair,
  type A2aSasKeyPair,
} from "./sas.js";
import {
  approveIncomingPairingRequest,
  recordIncomingPairingRequest,
  recordIncomingPairingReveal,
  rejectIncomingPairingRequest,
} from "./incoming.js";

/**
 * The owner's half of a pairing, end to end against the real store.
 *
 * The case that BITES is `refuses an agent that has the operator's scopes`: a
 * tool runs on its session's authority, and a session an operator drove carries
 * operator scopes, so scope alone does not separate a person from a model. If
 * that separation goes, the code stops meaning anything -- its whole purpose is
 * that a human on each side agrees out of band, and an agent that can submit
 * one has removed the only step that is not automatic.
 *
 * The pins around it are the four ways a code fails (wrong, malformed, expired,
 * tried too often), the two simultaneous opposite-direction requests that must
 * not confirm one another, and the peer that asks twice.
 */

const REMOTE = createA2aTestKeys();
const OTHER = createA2aTestKeys();
const HOST_AGENT = "researcher";
// Two share tokens, in the shape `share-token.ts` mints: 43 base64url
// characters. Fixed rather than minted so a failure reads the same twice.
const SHARE_TOKEN = "a".repeat(43);
const OTHER_SHARE_TOKEN = "b".repeat(43);
/** One salt for the fixture: the salt's job is precomputation, not per-test variety. */
const SALT = "fixture-salt";
/** The requester's contribution, as one fixture: a test is one exchange. */
const REQUESTER_EPHEMERAL = generateA2aSasKeyPair();

const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const HUMAN_READ_ONLY: A2aPairingCaller = { kind: "human", role: "operator", scopes: ["operator.read"] };
/** A tool call, on a session an operator drove: it holds the scopes and is still not a person. */
const AGENT: A2aPairingCaller = { kind: "agent", agentId: "main" };

let env: A2aTestEnvironment;

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-pairing-incoming-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId: HOST_AGENT,
    displayName: "Rae",
    shareToken: SHARE_TOKEN,
  });
});

afterEach(() => {
  env.dispose();
});

/**
 * One request, as the route makes it. The code does not exist yet: both sides
 * derive it once the requester has revealed, which `reveal` below does.
 */
async function raise(overrides?: { publicKey?: string; shareToken?: string; ephemeral?: A2aSasKeyPair }) {
  return await recordIncomingPairingRequest({
    requesterPublicKey: overrides?.publicKey ?? REMOTE.publicKey,
    requesterLabel: "acme",
    shareToken: overrides?.shareToken ?? SHARE_TOKEN,
    codeSalt: SALT,
    sasCommitment: a2aSasCommitment((overrides?.ephemeral ?? REQUESTER_EPHEMERAL).publicKey),
  });
}

/**
 * The requester's reveal, and the code the two sides now share.
 *
 * Derived here the way the REQUESTER derives it -- from its own private key and
 * the owner's public one -- so the test is checking that the owner reached the
 * same string by the other route, which is the whole claim of the scheme.
 */
async function reveal(
  raised: Awaited<ReturnType<typeof raise>>,
  overrides?: { publicKey?: string; ephemeral?: A2aSasKeyPair; now?: () => number },
): Promise<string> {
  if (!raised.ok) {
    throw new Error("the request was refused");
  }
  const ephemeral = overrides?.ephemeral ?? REQUESTER_EPHEMERAL;
  const publicKey = overrides?.publicKey ?? REMOTE.publicKey;
  const accepted = await recordIncomingPairingReveal({
    requesterPublicKey: publicKey,
    requestId: raised.request.requestId,
    shareToken: raised.publication.shareToken ?? "",
    ephemeralPublicKey: ephemeral.publicKey,
    // The reveal happens while the request is alive: a case that drives the
    // clock forward has to reveal on the EARLY one, or it is testing expiry
    // twice and the approval not at all.
    ...(overrides?.now ? { now: overrides.now } : {}),
  });
  if (!accepted.ok) {
    throw new Error(`the reveal was refused: ${accepted.reason}`);
  }
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  return deriveA2aSasCode({
    // This helper stands in for the REQUESTER: it holds the ephemeral the
    // reveal above sent, and the owner's contribution came back to it.
    role: "requester",
    privateKeyPem: ephemeral.privateKeyPem,
    peerEphemeralPublicKey: raised.ephemeralPublicKey,
    requesterKeyId: deriveA2aPeerKeyId(publicKey),
    ownerKeyId: self.peer.keyId,
    shareToken: raised.publication.shareToken ?? "",
    hostAgentId: raised.publication.hostAgentId,
    returnOrigin: raised.request.returnOrigin ?? "",
    requestId: raised.request.requestId,
    salt: SALT,
  });
}

describe("recording a request", () => {
  it("records a pending request and grants nothing (control: the flow runs)", async () => {
    const raised = await raise();
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }
    expect(raised.created).toBe(true);
    expect(raised.request.direction).toBe("export");
    // A peer row is a name for a key. Nothing is granted until a person types.
    expect(listA2aGrants()).toEqual([]);
  });

  it("stores a commitment and a contribution, and no code at all", async () => {
    const raised = await raise();
    if (!raised.ok) {
      throw new Error("the request was refused");
    }
    // Before the reveal there is no code on either side: it is derived from
    // both contributions, so the owner cannot hold one yet.
    expect(raised.request.codeHash).toBe("");
    expect(raised.request.holdsCode).toBe(false);
    expect(raised.request.sasCommitment).toBe(a2aSasCommitment(REQUESTER_EPHEMERAL.publicKey));
    expect(raised.ephemeralPublicKey).toBeTruthy();

    const code = await reveal(raised);
    const settled = getA2aPairingRequest(raised.request.requestId);
    // And afterwards it holds a SALTED HASH of the code it derived, never the
    // code: its person types what the other person reads out.
    expect(settled?.codeHash).toBe(a2aPairingCodeCommitment(code, SALT));
    expect(settled?.codeHash).not.toContain(code);
    expect(settled?.holdsCode).toBe(false);
    // The ephemeral key is gone with the exchange that needed it.
    expect(settled?.sasPrivateKeyPem).toBeUndefined();
  });

  it("refuses a reveal that is not what was committed to", async () => {
    // The commit step, doing its job: a second party that could reveal any key
    // after seeing this side's contribution could grind the code.
    const raised = await raise();
    if (!raised.ok) {
      throw new Error("the request was refused");
    }
    await expect(reveal(raised, { ephemeral: generateA2aSasKeyPair() })).rejects.toThrow(/bad_reveal/);
  });

  it("returns the same request when a peer asks twice", async () => {
    // Two pending requests for one triple would mean two codes, and a person
    // approving the older one after the peer moved on.
    const first = await raise();
    const again = await raise();
    expect(first.ok && again.ok && again.request.requestId).toBe(first.ok ? first.request.requestId : "");
    expect(again.ok && again.created).toBe(false);
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  // F10.
  it("refuses a request signed by this instance's own key", async () => {
    // One owner's two instances is the self-sharing case, and those are two
    // instances with two keys. A single instance importing its own publication
    // is a loop with nothing on the other end of it.
    const self = await ensureSelfA2aPeer();
    expect(self.ok).toBe(true);
    const result = await raise({
      publicKey: self.ok ? self.peer.publicKey : "",
    });
    expect(result).toEqual({ ok: false, reason: "self_peer" });
    expect(listA2aPairingRequests()).toEqual([]);
  });

  it("refuses a reveal that names a publication the request did not", async () => {
    // The token is in the SIGNED reveal body and was declared, type-checked and
    // then never read. It cannot be wrong without the request id also being
    // wrong today, which is exactly why the comparison is cheap: it makes an
    // assumption a reader would make anyway actually true.
    const raised = await raise();
    if (!raised.ok) {
      throw new Error("the request was refused");
    }
    expect(
      await recordIncomingPairingReveal({
        requesterPublicKey: REMOTE.publicKey,
        requestId: raised.request.requestId,
        shareToken: OTHER_SHARE_TOKEN,
        ephemeralPublicKey: REQUESTER_EPHEMERAL.publicKey,
      }),
    ).toEqual({ ok: false, reason: "unknown_request" });
  });

  it("refuses a share token this instance has not minted", async () => {
    expect(await raise({ shareToken: "c".repeat(43) })).toEqual({
      ok: false,
      reason: "unknown_publication",
    });
  });

  it("refuses a share token that belongs to a publication a PEER hosts", async () => {
    // The table holds both, and a row we did not host carries the token OUR
    // person pasted. Accepting a pairing request against one of those would be
    // this instance granting access to somebody else's agent.
    const peerToken = "d".repeat(43);
    await upsertA2aPublishedAgent({
      hostPeerId: "some-other-peer",
      hostAgentId: "theirs",
      shareToken: peerToken,
    });
    expect(await raise({ shareToken: peerToken })).toEqual({
      ok: false,
      reason: "unknown_publication",
    });
  });

  it("refuses a key it cannot read", async () => {
    expect(await raise({ publicKey: "" })).toEqual({ ok: false, reason: "bad_public_key" });
  });

  it("refuses a peer that already has a live grant", async () => {
    const raised = await raise();
    const code = await reveal(raised);
    const approved = await approveIncomingPairingRequest({
      requestId: listA2aPairingRequests()[0].requestId,
      code,
      caller: HUMAN,
    });
    expect(approved.ok).toBe(true);
    // A second ask from a peer that already has access has nothing to approve.
    expect(await raise({ ephemeral: generateA2aSasKeyPair() })).toEqual({
      ok: false,
      reason: "already_granted",
    });
  });
});

describe("approving a request", () => {
  async function pending() {
    const raised = await raise();
    const code = await reveal(raised);
    if (!raised.ok) {
      throw new Error(`could not raise a request: ${raised.reason}`);
    }
    return { code, requestId: raised.request.requestId };
  }

  it("grants on the right code, typed the way a person types it", async () => {
    const { code, requestId } = await pending();
    // Lower case, hyphenated, and with a zero heard as the letter O.
    const asTyped = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase().replaceAll("0", "o");
    const result = await approveIncomingPairingRequest({ requestId, code: asTyped, caller: HUMAN });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.grant).toMatchObject({ direction: "export", state: "active" });
    // The code is single-use: the request is gone.
    expect(getA2aPairingRequest(requestId)).toBeNull();
  });

  // THE ONE THAT BITES.
  it("refuses an agent that has the operator's scopes", async () => {
    const { code, requestId } = await pending();
    expect(await approveIncomingPairingRequest({ requestId, code, caller: AGENT })).toEqual({
      ok: false,
      reason: "human_confirmation_required",
    });
    // And the attempt is not even charged: a tool is refused before the code is
    // looked at, so it cannot burn a request the operator is about to approve.
    expect(getA2aPairingRequest(requestId)?.attempts).toBe(0);
    expect(listA2aGrants()).toEqual([]);
    // The same code from a person still works, which proves the refusal was
    // about the caller and not about the code.
    expect((await approveIncomingPairingRequest({ requestId, code, caller: HUMAN })).ok).toBe(true);
  });

  it("refuses a person without the scope", async () => {
    const { code, requestId } = await pending();
    expect(await approveIncomingPairingRequest({ requestId, code, caller: HUMAN_READ_ONLY })).toMatchObject({
      ok: false,
      reason: "missing_scope",
      scope: A2A_PAIRING_SCOPE,
    });
  });

  it("refuses a wrong code and keeps the request (regression pin: wrong code)", async () => {
    const { requestId } = await pending();
    expect(await approveIncomingPairingRequest({ requestId, code: "ZZZZZZZZZZ", caller: HUMAN })).toEqual({
      ok: false,
      reason: "invalid_code",
    });
    expect(getA2aPairingRequest(requestId)?.attempts).toBe(1);
  });

  it("charges a malformed code too", async () => {
    // Charging only well-formed guesses would tell a caller which of its
    // guesses were even the right shape.
    const { requestId } = await pending();
    expect(await approveIncomingPairingRequest({ requestId, code: "nope!", caller: HUMAN })).toEqual({
      ok: false,
      reason: "invalid_code",
    });
    expect(getA2aPairingRequest(requestId)?.attempts).toBe(1);
  });

  it("burns the request on the last attempt (regression pin: over-attempted)", async () => {
    const { code, requestId } = await pending();
    for (let attempt = 1; attempt < A2A_PAIRING_CODE_MAX_ATTEMPTS; attempt += 1) {
      expect(await approveIncomingPairingRequest({ requestId, code: "ZZZZZZZZZZ", caller: HUMAN })).toEqual({
        ok: false,
        reason: "invalid_code",
      });
    }
    expect(await approveIncomingPairingRequest({ requestId, code: "ZZZZZZZZZZ", caller: HUMAN })).toEqual({
      ok: false,
      reason: "too_many_attempts",
    });
    // And now the RIGHT code is refused as an unknown request, not as a used-up
    // one: a caller must not learn that it had the right code too late.
    expect(await approveIncomingPairingRequest({ requestId, code, caller: HUMAN })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
  });

  it("refuses an expired request exactly as it refuses one that never existed", async () => {
    const now = 1_000_000;
    const raised = await recordIncomingPairingRequest({
      requesterPublicKey: REMOTE.publicKey,
      shareToken: SHARE_TOKEN,
      codeSalt: SALT,
      sasCommitment: a2aSasCommitment(REQUESTER_EPHEMERAL.publicKey),
      now: () => now,
    });
    expect(raised.ok).toBe(true);
    const code = await reveal(raised, { now: () => now });
    const later = () => now + 60 * 60 * 1000;
    expect(
      await approveIncomingPairingRequest({
        requestId: raised.ok ? raised.request.requestId : "",
        code,
        caller: HUMAN,
        now: later,
      }),
    ).toEqual({ ok: false, reason: "unknown_request" });
    expect(
      await approveIncomingPairingRequest({ requestId: "never-existed", code, caller: HUMAN, now: later }),
    ).toEqual({ ok: false, reason: "unknown_request" });
  });

  it("refuses a code from one request used against another", async () => {
    // A code binds to its exact request, so a peer that holds one for agent A
    // cannot spend it on the pending request for agent B.
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    await upsertA2aPublishedAgent({
      hostPeerId: self.peer.peerId,
      hostAgentId: "planner",
      shareToken: OTHER_SHARE_TOKEN,
    });
    const first = await pending();
    const second = await recordIncomingPairingRequest({
      requesterPublicKey: OTHER.publicKey,
      shareToken: OTHER_SHARE_TOKEN,
      codeSalt: SALT,
      sasCommitment: a2aSasCommitment(REQUESTER_EPHEMERAL.publicKey),
    });
    expect(second.ok).toBe(true);
    expect(
      await approveIncomingPairingRequest({
        requestId: second.ok ? second.request.requestId : "",
        code: first.code,
        caller: HUMAN,
      }),
    ).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("cannot be confirmed by the opposite-direction request raised at the same moment", async () => {
    // Two instances asking each other at once. The incoming request is an
    // export; an import request is a different row with a different code, and
    // neither can stand in for the other.
    const { code, requestId } = await pending();
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const { createA2aPairingRequest } = await import("../store/pairing-requests.js");
    const outgoing = await createA2aPairingRequest({
      direction: "import",
      granteePeerId: self.peer.peerId,
      publicationId: "their-publication",
      codeHash: a2aPairingCodeCommitment(code, SALT),
      codeSalt: SALT,
      code,
      expiresAtMs: Date.now() + 600_000,
    });
    // The owner's approval will not touch the import row...
    expect(await approveIncomingPairingRequest({ requestId: outgoing.requestId, code, caller: HUMAN })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
    // ...and approving the export one leaves the import one pending.
    expect((await approveIncomingPairingRequest({ requestId, code, caller: HUMAN })).ok).toBe(true);
    expect(getA2aPairingRequest(outgoing.requestId)).not.toBeNull();
    expect(listA2aGrants({ direction: "import" })).toEqual([]);
  });
});

describe("rejecting a request", () => {
  it("drops it, and takes the same authority as approving", async () => {
    const raised = await raise();
    await reveal(raised);
    const requestId = raised.ok ? raised.request.requestId : "";
    expect(await rejectIncomingPairingRequest({ requestId, caller: AGENT })).toMatchObject({ ok: false });
    expect(getA2aPairingRequest(requestId)).not.toBeNull();
    expect(await rejectIncomingPairingRequest({ requestId, caller: HUMAN })).toEqual({ ok: true });
    expect(getA2aPairingRequest(requestId)).toBeNull();
    expect(findLiveA2aGrant({ direction: "export", granteePeerId: "any", publicationId: "any" })).toBeNull();
  });
});
