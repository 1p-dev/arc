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
import { deriveA2aSasCode, generateA2aSasKeyPair } from "./sas.js";
import { normalizeA2aPairingCode } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { listA2aPairingRequests } from "../store/pairing-requests.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import type { A2aPeerPairingTransport } from "./peer-client.js";
import { readOutgoingPairingCode, startOutgoingPairingRequest } from "./outgoing.js";

const OWNER = createA2aTestKeys();
const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const SHARE_URL = "https://acme.example/__a2a__/agent/researcher";

let env: A2aTestEnvironment;
let seen: Array<{ hostAgentId: string; sasCommitment: string }>;

/**
 * An owner that answers with a contribution of its own and keeps the first
 * commitment it sees, the way the real one does.
 */
function fakeOwner(): A2aPeerPairingTransport {
  let assigned: string | null = null;
  const ownerEphemeral = generateA2aSasKeyPair();
  return {
    requestPairing: async (_target, body) => {
      seen.push({ hostAgentId: body.hostAgentId, sasCommitment: body.sasCommitment });
      assigned ??= "owner-request-1";
      return {
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: assigned,
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: OWNER.publicKey,
          hostAgentId: body.hostAgentId,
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

describe("a key substituted in the middle", () => {
  it("makes the two people read out different codes", async () => {
    // A perfect MITM: it relays the owner's ephemeral contribution untouched,
    // so the Diffie-Hellman succeeds, and substitutes the LONG-TERM key in the
    // reply -- which is the one thing the old pairing recorded on trust.
    const ownerEphemeral = generateA2aSasKeyPair();
    const attacker = createA2aTestKeys();
    const transport: A2aPeerPairingTransport = {
      requestPairing: async (_target, body) => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "owner-request-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: attacker.publicKey,
          hostAgentId: body.hostAgentId,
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
      privateKeyPem: ownerEphemeral.privateKeyPem,
      peerEphemeralPublicKey: revealedEphemeral,
      requesterKeyId: self.ok ? self.peer.keyId : "",
      ownerKeyId: OWNER.keyId,
      requestId: "owner-request-1",
      salt: started.request.codeSalt ?? "",
    });
    expect(shown.ok && normalizeA2aPairingCode(shown.code)).not.toBe(ownersCode);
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
