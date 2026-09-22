import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, formatA2aPairingSecret, generateA2aPairingSecret } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { findLiveA2aGrant, listA2aGrants } from "../store/grants.js";
import { getA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import {
  approveIncomingPairingRequest,
  recordIncomingPairingProof,
  recordIncomingPairingRequest,
  rejectIncomingPairingRequest,
} from "./incoming.js";
import { a2aPairingProof, a2aPairingProofMatches } from "./proof.js";

/**
 * The owner's half of a pairing, end to end against the real store.
 *
 * TWO CASES BITE. `refuses an agent that has the operator's scopes`: a tool
 * runs on its session's authority, and a session an operator drove carries
 * operator scopes, so scope alone does not separate a person from a model, and
 * entering the code is the one step of a pairing that is always a person's.
 * And `refuses the friend's correct secret on a row somebody else made`: the
 * secret is only ever as good as the proof it is checked against, and a request
 * from any installation but the friend's carries a proof over other keys.
 *
 * The pins around them are the ways a code fails (wrong, malformed, expired,
 * tried too often, entered before any proof arrived, entered twice), the two
 * simultaneous opposite-direction requests that must not confirm one another,
 * and the peer that asks twice.
 */

const REMOTE = createA2aTestKeys();
const OTHER = createA2aTestKeys();
const HOST_AGENT = "researcher";
// Two share tokens, in the shape `share-token.ts` mints: 43 base64url
// characters. Fixed rather than minted so a failure reads the same twice.
const SHARE_TOKEN = "a".repeat(43);
const OTHER_SHARE_TOKEN = "b".repeat(43);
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

/** One request, as the route makes it. */
async function raise(overrides?: { publicKey?: string; shareToken?: string; returnOrigin?: string }) {
  return await recordIncomingPairingRequest({
    requesterPublicKey: overrides?.publicKey ?? REMOTE.publicKey,
    requesterLabel: "acme",
    shareToken: overrides?.shareToken ?? SHARE_TOKEN,
    ...(overrides?.returnOrigin ? { returnOrigin: overrides.returnOrigin } : {}),
  });
}

/**
 * What the ASKING installation does next: mint a secret, prove it holds it,
 * and keep the secret for its person to copy out.
 *
 * The proof is made here the way the REQUESTER makes it -- from what the
 * owner's reply told it -- so the test is checking that the owner rebuilds the
 * same transcript from its own rows, which is the whole claim of the scheme.
 * `seen` is what a middle would change on the way.
 */
async function prove(
  raised: Awaited<ReturnType<typeof raise>>,
  overrides?: {
    publicKey?: string;
    secret?: string;
    now?: () => number;
    seen?: { ownerPublicKey?: string; hostAgentId?: string; returnOrigin?: string };
  },
): Promise<string> {
  if (!raised.ok) {
    throw new Error("the request was refused");
  }
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const secret = overrides?.secret ?? generateA2aPairingSecret();
  const publicKey = overrides?.publicKey ?? REMOTE.publicKey;
  const accepted = await recordIncomingPairingProof({
    requesterPublicKey: publicKey,
    requestId: raised.request.requestId,
    shareToken: raised.publication.shareToken ?? "",
    proof: a2aPairingProof({
      secret,
      transcript: {
        role: "requester",
        wireVersion: A2A_PAIRING_WIRE_VERSION,
        requesterPublicKey: publicKey,
        ownerPublicKey: overrides?.seen?.ownerPublicKey ?? self.peer.publicKey,
        requestId: raised.request.requestId,
        shareToken: raised.publication.shareToken ?? "",
        hostAgentId: overrides?.seen?.hostAgentId ?? raised.publication.hostAgentId,
        returnOrigin: overrides?.seen?.returnOrigin ?? raised.request.returnOrigin ?? "",
      },
    }),
    // The proof lands while the request is alive: a case that drives the clock
    // forward has to prove on the EARLY one, or it is testing expiry twice and
    // the approval not at all.
    ...(overrides?.now ? { now: overrides.now } : {}),
  });
  if (!accepted.ok) {
    throw new Error(`the proof was refused: ${accepted.reason}`);
  }
  return secret;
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

  it("keeps the asking side's proof, and never the secret in any form", async () => {
    const raised = await raise();
    if (!raised.ok) {
      throw new Error("the request was refused");
    }
    // Before the proof there is nothing to check a secret against.
    expect(raised.request.requesterProof).toBeUndefined();
    expect(raised.request.holdsCode).toBe(false);

    const secret = await prove(raised);
    const kept = getA2aPairingRequest(raised.request.requestId);
    // A MAC, and nothing the secret can be read back out of: the row is not
    // worth stealing, and that is why the secret has to be long.
    expect(kept?.requesterProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(kept?.holdsCode).toBe(false);
    expect(kept?.ownerProof).toBeUndefined();
    expect(JSON.stringify(kept)).not.toContain(secret);
    // The WHOLE ROW, as SQLite holds it, and not only the fields the type names.
    const { db } = await import("../store/rows.js");
    const raw = db().prepare("SELECT * FROM a2a_pairing_requests WHERE request_id = ?").get(raised.request.requestId);
    expect(JSON.stringify(raw)).not.toContain(secret);
    expect(JSON.stringify(raw)).not.toContain(formatA2aPairingSecret(secret));
  });

  it("keeps the LATEST proof, so a lost reply is not a ten-minute deadlock", async () => {
    // The asking side mints a fresh secret on every attempt and shows its person
    // only the last one. Wire 3 kept the FIRST commitment, and a retry after a
    // dropped reply was refused for the whole life of the request (D5).
    const raised = await raise();
    await prove(raised);
    const second = await prove(raised);
    const requestId = raised.ok ? raised.request.requestId : "";
    expect((await approveIncomingPairingRequest({ requestId, code: second, caller: HUMAN })).ok).toBe(true);
  });

  it("refuses a proof that is not the shape of one, before it reads any row", async () => {
    const raised = await raise();
    const requestId = raised.ok ? raised.request.requestId : "";
    for (const proof of ["", "short", "A".repeat(44), `${"A".repeat(42)}!`]) {
      for (const id of [requestId, "never-existed"]) {
        expect(
          await recordIncomingPairingProof({
            requesterPublicKey: REMOTE.publicKey,
            requestId: id,
            shareToken: SHARE_TOKEN,
            proof,
          }),
        ).toEqual({ ok: false, reason: "bad_proof" });
      }
    }
  });

  it("takes a proof only from the peer the request is bound to", async () => {
    // The row is bound to the key that SIGNED the request. Anybody else naming
    // its id reads exactly what an id that never existed reads.
    const raised = await raise();
    await expect(prove(raised, { publicKey: OTHER.publicKey })).rejects.toThrow(/unknown_request/);
    expect(getA2aPairingRequest(raised.ok ? raised.request.requestId : "")?.requesterProof).toBeUndefined();
  });

  it("returns the same request when a peer asks twice", async () => {
    // Two pending requests for one triple would be two rows for one person to
    // choose between, and only one of them holds the live proof.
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

  it("refuses a proof that names a publication the request did not", async () => {
    // The token is in the SIGNED body. It cannot be wrong without the request
    // id also being wrong today, which is exactly why the comparison is cheap:
    // it makes an assumption a reader would make anyway actually true.
    const raised = await raise();
    if (!raised.ok) {
      throw new Error("the request was refused");
    }
    expect(
      await recordIncomingPairingProof({
        requesterPublicKey: REMOTE.publicKey,
        requestId: raised.request.requestId,
        shareToken: OTHER_SHARE_TOKEN,
        proof: a2aPairingProof({
          secret: generateA2aPairingSecret(),
          transcript: {
            role: "requester",
            wireVersion: A2A_PAIRING_WIRE_VERSION,
            requesterPublicKey: REMOTE.publicKey,
            ownerPublicKey: REMOTE.publicKey,
            requestId: raised.request.requestId,
            shareToken: OTHER_SHARE_TOKEN,
            hostAgentId: HOST_AGENT,
            returnOrigin: "",
          },
        }),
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
    const code = await prove(raised);
    const approved = await approveIncomingPairingRequest({
      requestId: listA2aPairingRequests()[0].requestId,
      code,
      caller: HUMAN,
    });
    expect(approved.ok).toBe(true);
    // A second ask from a peer that already has access has nothing to approve.
    expect(await raise()).toEqual({ ok: false, reason: "already_granted" });
  });

  it("gives a fresh request, not the spent one, to a peer whose grant was revoked a moment after approval", async () => {
    // An approved request keeps its row for the asking side to fetch the proof
    // from. It is not a pending request and must not be handed out as one.
    const raised = await raise();
    const code = await prove(raised);
    const requestId = raised.ok ? raised.request.requestId : "";
    const approved = await approveIncomingPairingRequest({ requestId, code, caller: HUMAN });
    if (!approved.ok) {
      throw new Error("the approval was refused");
    }
    const { revokeA2aGrant } = await import("../store/grants.js");
    await revokeA2aGrant(approved.grant.grantId);
    const again = await raise();
    expect(again.ok && again.created).toBe(true);
    expect(again.ok && again.request.requestId).not.toBe(requestId);
  });
});

describe("approving a request", () => {
  /** A code nobody minted, in the right shape. */
  const WRONG = "Z".repeat(30);

  async function pending() {
    const raised = await raise();
    const code = await prove(raised);
    if (!raised.ok) {
      throw new Error(`could not raise a request: ${raised.reason}`);
    }
    return { code, requestId: raised.request.requestId };
  }

  it("grants on the right code, pasted the way it arrives through a chat", async () => {
    const { code, requestId } = await pending();
    // As shown, then lower-cased, wrapped over two lines, and with a zero read
    // as the letter O.
    const asPasted = formatA2aPairingSecret(code).toLowerCase().replaceAll("0", "o").replace("-", "\n");
    const result = await approveIncomingPairingRequest({ requestId, code: asPasted, caller: HUMAN });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.grant).toMatchObject({ direction: "export", state: "active" });
    // The code is single-use. The row stays, CONSUMED, for one reader: the
    // status route, which hands our proof to the asking side. To every list it
    // is a request that is over.
    expect(listA2aPairingRequests()).toEqual([]);
    expect(getA2aPairingRequest(requestId)?.ownerProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("answers an approval with a proof of its own, which the asking side can verify", async () => {
    // The other half of the design: `approved` is worth nothing to the asking
    // side without this, and it verifies it as the REQUESTER sees the pairing.
    const raised = await raise({ returnOrigin: "https://asking.example" });
    const code = await prove(raised);
    const self = await ensureSelfA2aPeer();
    if (!raised.ok || !self.ok) {
      throw new Error("fixture");
    }
    expect((await approveIncomingPairingRequest({ requestId: raised.request.requestId, code, caller: HUMAN })).ok).toBe(
      true,
    );
    const asRequesterSeesIt = {
      wireVersion: A2A_PAIRING_WIRE_VERSION,
      requesterPublicKey: REMOTE.publicKey,
      ownerPublicKey: self.peer.publicKey,
      requestId: raised.request.requestId,
      shareToken: SHARE_TOKEN,
      hostAgentId: HOST_AGENT,
      returnOrigin: "https://asking.example",
    };
    const ownerProof = getA2aPairingRequest(raised.request.requestId)?.ownerProof;
    expect(
      a2aPairingProofMatches({ secret: code, transcript: { role: "owner", ...asRequesterSeesIt }, proof: ownerProof }),
    ).toBe(true);
    // And it is NOT the asking side's own proof handed back.
    expect(ownerProof).not.toBe(getA2aPairingRequest(raised.request.requestId)?.requesterProof);
  });

  // THE OTHER ONE THAT BITES.
  it("refuses the friend's correct secret on a row somebody else made", async () => {
    // THE RACE. An attacker who holds the link asks too, under its own key,
    // hoping the friend enters the secret on the wrong row. It cannot make a
    // proof under a secret it does not have, so it sends one under a secret of
    // its own. The friend's correct secret fails against it like a typo:
    // counted, no grant, and the friend's real row is untouched.
    const friend = await raise();
    const secret = await prove(friend);
    const attacker = await raise({ publicKey: OTHER.publicKey });
    await prove(attacker, { publicKey: OTHER.publicKey });
    const attackerRequestId = attacker.ok ? attacker.request.requestId : "";

    expect(await approveIncomingPairingRequest({ requestId: attackerRequestId, code: secret, caller: HUMAN })).toEqual({
      ok: false,
      reason: "invalid_code",
    });
    expect(getA2aPairingRequest(attackerRequestId)?.attempts).toBe(1);
    expect(listA2aGrants()).toEqual([]);
    // Control: on the friend's own row the same secret grants, to the friend.
    const approved = await approveIncomingPairingRequest({
      requestId: friend.ok ? friend.request.requestId : "",
      code: secret,
      caller: HUMAN,
    });
    expect(approved.ok && approved.peer.keyId).toBe(REMOTE.keyId);
    expect(listA2aGrants()).toHaveLength(1);
  });

  it("refuses the friend's correct secret when the attacker REPLAYS the friend's own proof on its row", async () => {
    // The attacker saw the friend's proof cross the wire and sends the same
    // bytes under its own request. The owner rebuilds the transcript from the
    // key that signed THIS request and from THIS request's id, so it is a MAC
    // over something else.
    const friend = await raise();
    const secret = await prove(friend);
    const friendsProof = getA2aPairingRequest(friend.ok ? friend.request.requestId : "")?.requesterProof ?? "";
    const attacker = await raise({ publicKey: OTHER.publicKey });
    const attackerRequestId = attacker.ok ? attacker.request.requestId : "";
    expect(
      await recordIncomingPairingProof({
        requesterPublicKey: OTHER.publicKey,
        requestId: attackerRequestId,
        shareToken: SHARE_TOKEN,
        proof: friendsProof,
      }),
    ).toEqual({ ok: true });
    expect(await approveIncomingPairingRequest({ requestId: attackerRequestId, code: secret, caller: HUMAN })).toEqual({
      ok: false,
      reason: "invalid_code",
    });
    expect(listA2aGrants()).toEqual([]);
  });

  it("refuses the correct secret when what the asking side SAW is not what this side holds", async () => {
    // A middle on a genuine link. Each of these is one thing it changed on the
    // way to the asking side, which then proved over what it was shown.
    for (const seen of [
      { ownerPublicKey: OTHER.publicKey },
      { hostAgentId: "admin-bot" },
      { returnOrigin: "https://elsewhere.example" },
    ]) {
      const raised = await raise({ returnOrigin: "https://asking.example" });
      const secret = await prove(raised, { seen });
      const requestId = raised.ok ? raised.request.requestId : "";
      expect(
        await approveIncomingPairingRequest({ requestId, code: secret, caller: HUMAN }),
        JSON.stringify(seen),
      ).toEqual({ ok: false, reason: "invalid_code" });
      expect(listA2aGrants()).toEqual([]);
      await rejectIncomingPairingRequest({ requestId, caller: HUMAN });
    }
  });

  it("cannot be approved by any code before a proof has arrived, and says so as a wrong code", async () => {
    const raised = await raise();
    const requestId = raised.ok ? raised.request.requestId : "";
    expect(await approveIncomingPairingRequest({ requestId, code: generateA2aPairingSecret(), caller: HUMAN })).toEqual(
      { ok: false, reason: "invalid_code" },
    );
    expect(getA2aPairingRequest(requestId)?.attempts).toBe(1);
  });

  it("refuses a replayed approval: the right code a second time finds nothing to approve", async () => {
    const { code, requestId } = await pending();
    expect((await approveIncomingPairingRequest({ requestId, code, caller: HUMAN })).ok).toBe(true);
    const proofBefore = getA2aPairingRequest(requestId)?.ownerProof;
    expect(await approveIncomingPairingRequest({ requestId, code, caller: HUMAN })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
    // Nor can anything rewrite either proof on a consumed row, or reject it.
    await expect(prove(await raiseAgainst(requestId))).rejects.toThrow(/unknown_request/);
    expect(await rejectIncomingPairingRequest({ requestId, caller: HUMAN })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
    expect(getA2aPairingRequest(requestId)?.ownerProof).toBe(proofBefore);
    expect(listA2aGrants()).toHaveLength(1);
  });

  /** The shape `prove` takes, aimed at a request that already exists. */
  async function raiseAgainst(requestId: string): Promise<Awaited<ReturnType<typeof raise>>> {
    const request = getA2aPairingRequest(requestId);
    const self = await ensureSelfA2aPeer();
    if (!request || !self.ok) {
      throw new Error("fixture");
    }
    const { getA2aPublishedAgent } = await import("../store/publications.js");
    const { getA2aPeer } = await import("../store/peers.js");
    const publication = getA2aPublishedAgent(request.publicationId);
    const peer = getA2aPeer(request.granteePeerId);
    if (!publication || !peer) {
      throw new Error("fixture");
    }
    return { ok: true, request, peer, publication, created: false };
  }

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
    expect(await approveIncomingPairingRequest({ requestId, code: WRONG, caller: HUMAN })).toEqual({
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
      expect(await approveIncomingPairingRequest({ requestId, code: WRONG, caller: HUMAN })).toEqual({
        ok: false,
        reason: "invalid_code",
      });
    }
    expect(await approveIncomingPairingRequest({ requestId, code: WRONG, caller: HUMAN })).toEqual({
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
      now: () => now,
    });
    expect(raised.ok).toBe(true);
    const code = await prove(raised, { now: () => now });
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
    const second = await raise({ publicKey: OTHER.publicKey, shareToken: OTHER_SHARE_TOKEN });
    await prove(second, { publicKey: OTHER.publicKey });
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
      // An asking row names no publication: it holds what the link claimed.
      publicationId: "",
      claimed: {
        origin: "https://their.example",
        shareToken: "t".repeat(43),
        hostAgentId: "their-agent",
        peerPublicKey: "their-public-key",
      },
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
    await prove(raised);
    const requestId = raised.ok ? raised.request.requestId : "";
    expect(await rejectIncomingPairingRequest({ requestId, caller: AGENT })).toMatchObject({ ok: false });
    expect(getA2aPairingRequest(requestId)).not.toBeNull();
    expect(await rejectIncomingPairingRequest({ requestId, caller: HUMAN })).toEqual({ ok: true });
    expect(getA2aPairingRequest(requestId)).toBeNull();
    expect(findLiveA2aGrant({ direction: "export", granteePeerId: "any", publicationId: "any" })).toBeNull();
  });
});
