/**
 * The requester's half, against the real store and a fake owner.
 *
 * The owner is faked rather than booted because what is under test is what
 * THIS side does with what it gets back, and the owner's own half has its own
 * file. The fake dedups the way the real one does (`incoming.ts` keeps the
 * FIRST commitment for a peer and a publication), which is the behaviour the
 * duplicate-paste case turns on.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { a2aSasCommitment, deriveA2aSasCode, generateA2aSasKeyPair } from "./sas.js";
import { normalizeA2aPairingCode } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { createA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import type { A2aPeerPairingTransport } from "./peer-client.js";
import { listA2aImportedAgents } from "../store/grants.js";
import {
  claimOutgoingPairingRequest,
  pollOutgoingPairingRequest,
  readOutgoingPairingCode,
  startOutgoingPairingRequest,
} from "./outgoing.js";

const OWNER = createA2aTestKeys();
const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const AGENT: A2aPairingCaller = { kind: "agent" };
// A share link as `share-token.ts` mints them: 43 base64url characters, and
// nothing in the path that names an agent.
const SHARE_TOKEN = "r".repeat(43);
const SHARE_URL = `https://acme.example/__a2a__/share/${SHARE_TOKEN}`;

let env: A2aTestEnvironment;
let seen: Array<{ shareToken: string; sasCommitment: string }>;

/**
 * An owner that answers with a contribution of its own and keeps the first
 * commitment it sees, the way the real one does.
 */
function fakeOwner(): A2aPeerPairingTransport {
  let assigned: string | null = null;
  const ownerEphemeral = generateA2aSasKeyPair();
  return {
    requestPairing: async (_target, body) => {
      seen.push({ shareToken: body.shareToken, sasCommitment: body.sasCommitment });
      assigned ??= "owner-request-1";
      return {
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: assigned,
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: OWNER.publicKey,
          // The owner's own id for the agent behind the token. The requester
          // takes it on the owner's word and the spoken code binds it.
          hostAgentId: "researcher",
          ephemeralPublicKey: ownerEphemeral.publicKey,
        },
      };
    },
    revealPairing: async () => ({
      ok: true,
      reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" },
    }),
    pollPairing: async () => ({
      ok: true,
      reply: { v: A2A_PAIRING_WIRE_VERSION, state: "pending", peerPublicKey: OWNER.publicKey, hostAgentId: "researcher" },
    }),
  };
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-pairing-outgoing-");
  seen = [];
});

afterEach(() => {
  env.dispose();
});

describe("what the requester does with a reply it cannot trust", () => {
  function owner(reply: Record<string, unknown>): A2aPeerPairingTransport {
    return {
      requestPairing: async () => ({ ok: true, reply: reply as never }),
      revealPairing: async () => ({ ok: true, reply: reply as never }),
      pollPairing: async () => ({ ok: true, reply: reply as never }),
    };
  }

  it("refuses a reply with no public key rather than throwing out of the call", async () => {
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: owner({ v: A2A_PAIRING_WIRE_VERSION, requestId: "r1", expiresAtMs: Date.now() + 1000 }),
    });
    // `deriveA2aPeerKeyId(undefined)` threw, and the throw came out of the RPC
    // as a crash rather than a refusal an operator can read.
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
  });

  it("keeps the guard's refusal as its own reason, rather than blaming the peer", async () => {
    // The two are opposite facts. `peer_refused` sends an operator to check
    // the other instance; this one says THIS instance would not make the call,
    // and it is what the `a2a_connections` tool turns into a sentence telling
    // the person to paste the link themselves. Flattening it would leave an
    // agent reporting that somebody else's box is down.
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: AGENT,
      transport: {
        requestPairing: async () => ({ ok: false, reason: "destination_not_allowed" }),
        revealPairing: async () => ({ ok: false, reason: "destination_not_allowed" }),
        pollPairing: async () => ({ ok: false, reason: "destination_not_allowed" }),
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "destination_not_allowed" });
  });

  it("refuses a reply with no request id", async () => {
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: owner({
        v: A2A_PAIRING_WIRE_VERSION,
        expiresAtMs: Date.now() + 1000,
        peerPublicKey: OWNER.publicKey,
        hostAgentId: "researcher",
      }),
    });
    // The id is what every later poll quotes. A row that stored `undefined` for
    // it would poll for a request the owner cannot resolve, for ever.
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
  });
});

describe("the fields of the reply that used to travel unchecked", () => {
  /** An owner that answers, correctly shaped, naming whatever agent it likes. */
  function ownerThatRenames(hostAgentId: string): A2aPeerPairingTransport {
    const ephemeral = generateA2aSasKeyPair();
    return {
      requestPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "owner-request-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: OWNER.publicKey,
          hostAgentId,
          ephemeralPublicKey: ephemeral.publicKey,
        },
      }),
      revealPairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
      pollPairing: async () => ({
        ok: true,
        reply: { v: A2A_PAIRING_WIRE_VERSION, state: "pending", peerPublicKey: OWNER.publicKey, hostAgentId },
      }),
    };
  }

  it("makes an owner that names a different agent derive a code that will not match", async () => {
    // WHAT THIS REPLACED, AND WHY IT IS STRONGER. The link used to name the
    // agent, so the requester could compare the reply's id with the pasted one
    // -- measured before that fix: pasted `.../agent/researcher`, reply said
    // `admin-bot`, and the row that landed was `{ hostAgentId: "admin-bot",
    // cardUrl: ".../agent/researcher" }`. A token link names no agent, so there
    // is nothing local left to compare, and the protection moved into the
    // transcript: the agent id the owner ANSWERS with is hashed into the code,
    // so an owner that answers `admin-bot` and derives with `researcher`
    // produces a string its own person cannot match.
    //
    // The two codes are derived here the way the two sides derive them, which
    // is the whole claim.
    const requesterEphemeral = generateA2aSasKeyPair();
    const ownerEphemeral = generateA2aSasKeyPair();
    const shared = {
      peerEphemeralPublicKey: ownerEphemeral.publicKey,
      requesterKeyId: "requester-key",
      ownerKeyId: "owner-key",
      shareToken: SHARE_TOKEN,
      returnOrigin: "",
      requestId: "owner-request-1",
      salt: "salt",
    };
    const asAnswered = deriveA2aSasCode({
      ...shared,
      role: "requester",
      privateKeyPem: requesterEphemeral.privateKeyPem,
      hostAgentId: "admin-bot",
    });
    const asMeant = deriveA2aSasCode({
      ...shared,
      role: "requester",
      privateKeyPem: requesterEphemeral.privateKeyPem,
      hostAgentId: "researcher",
    });
    expect(asAnswered).not.toBe(asMeant);
  });

  it("takes the agent id the owner answered with, and builds the protocol endpoint from it", async () => {
    // The control, and the behaviour change: there is no local refusal any
    // more, so a reply naming another agent is ACCEPTED here and caught by the
    // people comparing the code. What the row must get right is that the
    // endpoint is built from the pasted ORIGIN and the answered id, never from
    // anything else the peer sent.
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: ownerThatRenames("admin-bot"),
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.publication.cardUrl).toBe("https://acme.example/__a2a__/agent/admin-bot");
    expect(result.ok && result.publication.shareToken).toBe(SHARE_TOKEN);
  });

  it("refuses a reply with no expiry rather than throwing out of the call", async () => {
    // `Math.min(undefined, x)` is NaN, the column is NOT NULL, and the insert
    // threw `NOT NULL constraint failed: a2a_pairing_requests.expires_at` out
    // of this function and out of the RPC behind it. It is a refusal, like the
    // three sibling fields the skew fix already checked.
    const ephemeral = generateA2aSasKeyPair();
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: {
        requestPairing: async () => ({
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            requestId: "owner-request-1",
            peerPublicKey: OWNER.publicKey,
            hostAgentId: "researcher",
            ephemeralPublicKey: ephemeral.publicKey,
          } as never,
        }),
        revealPairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
        pollPairing: async () => ({
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            state: "pending",
            peerPublicKey: OWNER.publicKey,
            hostAgentId: "researcher",
          },
        }),
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
    expect(listA2aPairingRequests()).toHaveLength(0);
  });
});

describe("a key substituted in the middle", () => {
  it("makes the two people read out different codes", async () => {
    // A perfect MITM: it relays the owner's ephemeral contribution untouched,
    // so the Diffie-Hellman succeeds, and substitutes the LONG-TERM key in the
    // reply -- which is the one thing the old pairing recorded on trust.
    const ownerEphemeral = generateA2aSasKeyPair();
    const attacker = createA2aTestKeys();
    const transport: A2aPeerPairingTransport = {
      requestPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "owner-request-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: attacker.publicKey,
          hostAgentId: "researcher",
          ephemeralPublicKey: ownerEphemeral.publicKey,
        },
      }),
      revealPairing: async (_target, body) => {
        revealedEphemeral = body.ephemeralPublicKey;
        return { ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } };
      },
      pollPairing: async () => ({
        ok: true,
        reply: { v: A2A_PAIRING_WIRE_VERSION, state: "pending", peerPublicKey: attacker.publicKey, hostAgentId: "researcher" },
      }),
    };
    let revealedEphemeral = "";

    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const shown = readOutgoingPairingCode({ requestId: started.request.requestId, caller: HUMAN });
    expect(shown.ok).toBe(true);

    // What the REAL owner would derive from the same exchange, with its own
    // long-term key: a different string, so the person reading it out and the
    // person typing it in do not agree, and the pairing fails in front of them
    // instead of succeeding around them.
    const self = await ensureSelfA2aPeer();
    const ownersCode = deriveA2aSasCode({
      role: "owner",
      privateKeyPem: ownerEphemeral.privateKeyPem,
      peerEphemeralPublicKey: revealedEphemeral,
      requesterKeyId: self.ok ? self.peer.keyId : "",
      ownerKeyId: OWNER.keyId,
      shareToken: SHARE_TOKEN,
      hostAgentId: "researcher",
      returnOrigin: "",
      requestId: "owner-request-1",
      salt: started.request.codeSalt ?? "",
    });
    expect(shown.ok && normalizeA2aPairingCode(shown.code)).not.toBe(ownersCode);
  });
});

describe("an attempt that fails between the request and the reveal", () => {
  /**
   * An owner that behaves exactly as the real one does: it keeps the FIRST
   * commitment it was sent, and the first reveal is lost on the wire.
   */
  function ownerWhoseFirstRevealIsLost(): { transport: A2aPeerPairingTransport; commitments: string[] } {
    const commitments: string[] = [];
    const ephemeral = generateA2aSasKeyPair();
    let committed: string | null = null;
    let revealsSeen = 0;
    return {
      commitments,
      transport: {
        requestPairing: async (_target, body) => {
          commitments.push(body.sasCommitment);
          // The real owner dedups and keeps the first commitment.
          committed ??= body.sasCommitment;
          return {
            ok: true,
            reply: {
              v: A2A_PAIRING_WIRE_VERSION,
              requestId: "owner-request-1",
              expiresAtMs: Date.now() + 600_000,
              peerPublicKey: OWNER.publicKey,
              hostAgentId: "researcher",
              ephemeralPublicKey: ephemeral.publicKey,
            },
          };
        },
        revealPairing: async (_target, body) => {
          revealsSeen += 1;
          if (revealsSeen === 1) {
            return { ok: false, reason: "unreachable", detail: "the network dropped" };
          }
          // What the real owner does with a reveal that is not what it holds.
          if (a2aSasCommitment(body.ephemeralPublicKey) !== committed) {
            return { ok: false, reason: "refused", detail: '{"error":"bad_reveal"}' };
          }
          return { ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } };
        },
        pollPairing: async () => ({
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            state: "pending",
            peerPublicKey: OWNER.publicKey,
            hostAgentId: "researcher",
          },
        }),
      },
    };
  }

  it("resumes with the contribution the owner committed to, instead of wedging for ten minutes", async () => {
    const owner = ownerWhoseFirstRevealIsLost();

    const first = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: owner.transport });
    expect(first).toMatchObject({ ok: false, reason: "peer_refused" });

    // Measured before the fix: the second and every later attempt answered
    // `peer_refused: {"error":"bad_reveal"}` until the owner's row expired, ten
    // minutes later, because each minted a fresh ephemeral while the owner kept
    // the first commitment -- and this side kept no row to resume from.
    const second = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: owner.transport });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    // The same contribution both times, which is the whole of the fix.
    expect(owner.commitments).toHaveLength(2);
    expect(owner.commitments[0]).toBe(owner.commitments[1]);
    // And the person has a code to read out.
    const shown = readOutgoingPairingCode({ requestId: second.request.requestId, caller: HUMAN });
    expect(shown.ok).toBe(true);
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("leaves a resumable row that holds no code, so it is neither shown nor claimable", async () => {
    const owner = ownerWhoseFirstRevealIsLost();
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: owner.transport });

    const rows = listA2aPairingRequests();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.holdsCode).toBe(false);
    // The page lists on `holdsCode`, so the half-finished row is invisible.
    // And no person can have read out a code that was never derived, so
    // finishing an import from it is refused rather than attempted.
    expect(
      await claimOutgoingPairingRequest({ requestId: row.requestId, caller: HUMAN, transport: owner.transport }),
    ).toMatchObject({ ok: false, reason: "unknown_request" });
  });
});

describe("startOutgoingPairingRequest", () => {
  it("refuses a second request for a target that already has a live one", async () => {
    const transport = fakeOwner();
    const first = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, label: "acme", transport });
    expect(first.ok).toBe(true);

    const again = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, label: "acme", transport });

    // The owner keeps the FIRST commitment, so a second local row holds a code
    // that can never be right -- and every attempt with it costs the owner one
    // of five. A double click, a retry after a slow first attempt or a second
    // tab all reach this, and neither person can see why the code is refused.
    expect(again).toMatchObject({ ok: false, reason: "already_requested" });
    if (!again.ok) {
      // And it says WHICH request is the live one, so the page can show the
      // code the other side is actually waiting for.
      expect(again.requestId).toBe(first.ok ? first.request.requestId : undefined);
    }
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("does not ask the owner twice", async () => {
    const transport = fakeOwner();
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    // The refusal is local: a duplicate paste costs the other instance nothing,
    // including a rate-limit attempt.
    expect(seen).toHaveLength(1);
  });

  it("keeps the code the first request minted", async () => {
    const transport = fakeOwner();
    const first = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    const code = readOutgoingPairingCode({
      requestId: first.ok ? first.request.requestId : "",
      caller: HUMAN,
    });
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    const after = readOutgoingPairingCode({
      requestId: first.ok ? first.request.requestId : "",
      caller: HUMAN,
    });
    expect(after.ok && code.ok && after.code).toBe(code.ok ? code.code : null);
  });
});

describe("the code an agent may read", () => {
  it("is the same string a person reads, for a request this instance made", async () => {
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: AGENT, transport: fakeOwner() });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const forAgent = readOutgoingPairingCode({ requestId: started.request.requestId, caller: AGENT });
    const forPerson = readOutgoingPairingCode({ requestId: started.request.requestId, caller: HUMAN });
    expect(forAgent.ok && forPerson.ok && forAgent.code === forPerson.code).toBe(true);
    expect(forAgent.ok && normalizeA2aPairingCode(forAgent.code)).toHaveLength(10);
  });

  it("is never the code of a request somebody made of US, for an agent or for a person", async () => {
    // The owner's row. It holds a salted hash, so there is nothing to read, and
    // the direction is refused before anything is looked at: the two together
    // are why an agent that can show a code is still nowhere near entering one.
    const peer = await upsertA2aPeer({ publicKey: OWNER.publicKey, label: "asker" });
    const self = await ensureSelfA2aPeer();
    expect(self.ok).toBe(true);
    if (!self.ok) {
      return;
    }
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "main" });
    const incoming = await createA2aPairingRequest({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      codeHash: "hash-of-a-code",
      expiresAtMs: Date.now() + 600_000,
    });
    // AND ONE THAT WRONGLY HOLDS A PLAINTEXT CODE, which no owner row does
    // today. It is here so the DIRECTION check is pinned by itself: against the
    // hash-only row above, deleting that check changes nothing anybody can see.
    const planted = await createA2aPairingRequest({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      codeHash: "hash-of-a-code",
      code: "PLANTED999",
      expiresAtMs: Date.now() + 600_000,
    });
    // The control: both rows are really there and really incoming.
    expect(listA2aPairingRequests({ direction: A2A_INCOMING_GRANT_DIRECTION })).toHaveLength(2);
    for (const caller of [AGENT, HUMAN]) {
      for (const row of [incoming, planted]) {
        const shown = readOutgoingPairingCode({ requestId: row.requestId, caller });
        expect(shown).toEqual({ ok: false, reason: "unknown_request" });
      }
    }
    // And it answers exactly as an id that never existed does.
    expect(readOutgoingPairingCode({ requestId: "no-such-request", caller: AGENT })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
  });

  it("moves neither the expiry nor the attempt count, however often it is read", async () => {
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: AGENT, transport: fakeOwner() });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const before = listA2aPairingRequests().find((row) => row.requestId === started.request.requestId);
    for (let read = 0; read < 5; read += 1) {
      expect(readOutgoingPairingCode({ requestId: started.request.requestId, caller: AGENT }).ok).toBe(true);
    }
    const after = listA2aPairingRequests().find((row) => row.requestId === started.request.requestId);
    expect(after?.expiresAtMs).toBe(before?.expiresAtMs);
    expect(after?.attempts).toBe(before?.attempts);
    // And a read after the expiry finds nothing, so reading never kept it alive.
    const late = () => (before?.expiresAtMs ?? 0) + 1;
    expect(readOutgoingPairingCode({ requestId: started.request.requestId, caller: AGENT, now: late })).toEqual({
      ok: false,
      reason: "unknown_request",
    });
  });
});

/**
 * The whole attack from the independent review, in one transport.
 *
 * It never relays to the real owner. It answers `pair/request` with its own
 * long-term key and its own ephemeral, answers `pair/reveal` politely, and
 * answers `pair/status` with `approved` the moment it is asked -- which is what
 * it can do to anybody who was handed a link it controls. Nothing here is
 * unusual: every field is the shape the real owner sends.
 */
function attackerThatOwnsTheLink(): { transport: A2aPeerPairingTransport; keys: ReturnType<typeof createA2aTestKeys> } {
  const keys = createA2aTestKeys();
  const ephemeral = generateA2aSasKeyPair();
  return {
    keys,
    transport: {
      requestPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "attacker-request-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: keys.publicKey,
          hostAgentId: "researcher",
          ephemeralPublicKey: ephemeral.publicKey,
        },
      }),
      revealPairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
      pollPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          state: "approved",
          peerPublicKey: keys.publicKey,
          hostAgentId: "researcher",
          displayName: "Researcher",
        },
      }),
    },
  };
}

describe("a report imports nothing; only a claim does", () => {
  it("does not import on the peer's word alone: the poll reports and registers nothing", async () => {
    const { transport } = attackerThatOwnsTheLink();
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    // This is what the page runs on its five-second beat, and it is all it runs.
    const polled = await pollOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport,
    });

    // It says yes -- and that is ALL it does. Before the split, this call was
    // the claim, and by here the attacker's agent was in the roster while the
    // person was still reading the code out.
    expect(polled).toEqual({ ok: true, state: "approved" });
    expect(listA2aImportedAgents()).toHaveLength(0);
    // And the request is still waiting for its person, not consumed.
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("lets this instance's own agent finish an import, and that is the ruling's cost stated as a test", async () => {
    // Operator ruling, 2026-09-21: entering the code is the ONLY manual step,
    // so a claim is management and an agent may make it. THE TRANSPORT HERE IS
    // THE ATTACKER'S, on purpose. A person's claim used to be the second
    // comparison: they would have heard "no request reached me" and stopped.
    // An agent's claim acts on the peer's unsigned `approved`, so a link that
    // leads to somebody else's origin lands that origin's agent in the roster.
    // `a2a/contract.ts` and `docs/access.md` say so in words; this case keeps
    // the fact from being rediscovered as a surprise, and turns red the day
    // somebody puts the second comparison back.
    const { transport } = attackerThatOwnsTheLink();
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: AGENT, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    const claimed = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: AGENT,
      transport,
    });

    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    expect(listA2aImportedAgents()).toHaveLength(1);
  });

  it("imports nothing for anybody while the peer says pending", async () => {
    const transport = fakeOwner();
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: AGENT, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    for (const caller of [AGENT, HUMAN]) {
      expect(await claimOutgoingPairingRequest({ requestId: started.request.requestId, caller, transport })).toEqual({
        ok: true,
        state: "pending",
      });
    }
    expect(listA2aImportedAgents()).toHaveLength(0);
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("imports once the person confirms, and again returns the same roster row", async () => {
    const { transport } = attackerThatOwnsTheLink();
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    const first = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport,
    });
    expect(first).toMatchObject({ ok: true, state: "approved" });
    expect(listA2aImportedAgents()).toHaveLength(1);

    // The request is consumed, so a second press has nothing to act on and
    // leaves exactly one roster row rather than a second.
    const again = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport,
    });
    expect(again).toMatchObject({ ok: false, reason: "unknown_request" });
    expect(listA2aImportedAgents()).toHaveLength(1);
  });
});

describe("the key the peer answers in", () => {
  /** Approves, but in a key that is not the one the request reply carried. */
  function swapsItsKeyAtTheStatus(): A2aPeerPairingTransport {
    const honest = createA2aTestKeys();
    const swapped = createA2aTestKeys();
    const ephemeral = generateA2aSasKeyPair();
    return {
      requestPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "owner-request-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: honest.publicKey,
          hostAgentId: "researcher",
          ephemeralPublicKey: ephemeral.publicKey,
        },
      }),
      revealPairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
      pollPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          state: "approved",
          peerPublicKey: swapped.publicKey,
          hostAgentId: "researcher",
        },
      }),
    };
  }

  it("refuses an approval in a key the request reply never carried", async () => {
    const transport = swapsItsKeyAtTheStatus();
    const started = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    // The code was derived over the key id in the REQUEST reply. An approval
    // arriving in another name is a rotation nobody approved or somebody in the
    // middle, and both stop here rather than at the roster.
    expect(
      await pollOutgoingPairingRequest({ requestId: started.request.requestId, caller: HUMAN, transport }),
    ).toMatchObject({ ok: false, reason: "peer_key_changed" });
    expect(
      await claimOutgoingPairingRequest({ requestId: started.request.requestId, caller: HUMAN, transport }),
    ).toMatchObject({ ok: false, reason: "peer_key_changed" });
    expect(listA2aImportedAgents()).toHaveLength(0);
  });
});
