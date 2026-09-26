/**
 * What a FORGED link may write, which is its own request row and nothing else.
 *
 * Found by the independent review of pairing wire 4. The reply to a pairing
 * request is a plain JSON body: whatever answers a link can name any public key
 * and any agent id, and both are things a stranger can hold. The asking side
 * used to resolve a peer row and UPSERT a publication row from that reply,
 * before any proof, so a forged link that named a friend's key and agent
 * rewrote the address and the share token of the connection that already
 * existed, and every later message went, signed, to the forger. Pasted while a
 * genuine request was pending, it moved that request's polls to the forger and
 * burned it in five beats.
 *
 * The rule these pin: nothing keyed on a peer's unsigned reply is written
 * before the owner's proof verifies. The asking request row holds what the
 * link's installation claimed; the peer row, the publication row and the import
 * are written by the claim that verified the proof, and by nothing earlier.
 *
 * Each case compares the tables themselves, not a projection of them, because
 * the defect was a write no reader of the request noticed.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, generateA2aPairingSecret } from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { listA2aGrants, listA2aImportedAgents } from "../store/grants.js";
import { createA2aPairingRequest, getA2aPairingRequest, listA2aPairingRequests } from "../store/pairing-requests.js";
import { db } from "../store/rows.js";
import { resolveA2aClientTarget } from "../transport/target.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import {
  claimOutgoingPairingRequest,
  pollOutgoingPairingRequest,
  readOutgoingPairingCode,
  startOutgoingPairingRequest,
} from "./outgoing.js";
import { honestA2aOwner } from "./pairing.test-helpers.js";
import type { A2aPeerPairingTransport } from "./peer-client.js";
import { a2aPairingProof } from "./proof.js";

const OWNER = createA2aTestKeys();
const FORGER = createA2aTestKeys();
const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const AGENT: A2aPairingCaller = { kind: "agent" };
const GENUINE_TOKEN = "r".repeat(43);
const GENUINE_URL = `https://acme.example/__a2a__/share/${GENUINE_TOKEN}`;
const GENUINE_ENDPOINT = "https://acme.example/__a2a__/agent/researcher";
const FORGED_TOKEN = "e".repeat(43);
const FORGED_URL = `https://evil.example/__a2a__/share/${FORGED_TOKEN}`;

/** Everything pairing can write to, row for row, in a stable order. */
const TABLES = [
  "a2a_peers",
  "a2a_published_agents",
  "a2a_grants",
  "a2a_imported_agents",
  "a2a_pairing_requests",
] as const;

type Snapshot = Record<(typeof TABLES)[number], string[]>;

function snapshot(): Snapshot {
  return Object.fromEntries(
    TABLES.map((table) => [
      table,
      (db().prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>)
        .map((row) => JSON.stringify(row, Object.keys(row).toSorted()))
        .toSorted(),
    ]),
  ) as Snapshot;
}

/**
 * Whatever answers a forged link. It knows what a stranger can know: a public
 * key and an agent id. It is never sent the secret, so it proves nothing.
 */
function forgedOwner(claims: { publicKey: string; hostAgentId: string; requestId: string }) {
  const polls: Array<{ origin: string; shareToken: string }> = [];
  const transport: A2aPeerPairingTransport = {
    requestPairing: async () => ({
      ok: true,
      reply: {
        v: A2A_PAIRING_WIRE_VERSION,
        requestId: claims.requestId,
        expiresAtMs: Date.now() + 600_000,
        peerPublicKey: claims.publicKey,
        hostAgentId: claims.hostAgentId,
      },
    }),
    provePairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
    pollPairing: async (target, body) => {
      polls.push({ origin: target.origin, shareToken: body.shareToken });
      return {
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          state: "approved",
          peerPublicKey: claims.publicKey,
          hostAgentId: claims.hostAgentId,
        },
      };
    },
  };
  return { transport, polls };
}

/** The genuine pairing, finished by the honest owner's person entering the code. */
async function connectGenuinely() {
  const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
  const started = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
  if (!started.ok) {
    throw new Error(`the genuine request was refused: ${started.reason}`);
  }
  const shown = readOutgoingPairingCode({ requestId: started.request.requestId, caller: HUMAN });
  if (!shown.ok) {
    throw new Error("the genuine request has no code");
  }
  expect(owner.enter(shown.code)).toBe(true);
  const claimed = await claimOutgoingPairingRequest({
    requestId: started.request.requestId,
    caller: HUMAN,
    transport: owner.transport,
  });
  expect(claimed).toMatchObject({ ok: true, state: "approved" });
  const grant = listA2aGrants({ direction: A2A_OUTGOING_GRANT_DIRECTION })[0];
  if (!grant) {
    throw new Error("the genuine pairing left no grant");
  }
  return grant;
}

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-pairing-forged-link-");
});

afterEach(() => {
  env.dispose();
});

describe("a forged link pasted while a genuine connection exists", () => {
  for (const [who, caller] of [
    ["a person", HUMAN],
    ["this instance's agent", AGENT],
  ] as const) {
    it(`leaves the connection's address and share token alone, pasted by ${who}`, async () => {
      const grant = await connectGenuinely();
      const before = snapshot();
      expect(resolveA2aClientTarget(grant.grantId)).toMatchObject({ ok: true, target: { cardUrl: GENUINE_ENDPOINT } });

      // The friend's PUBLIC key and the agent's id, at somebody else's origin.
      const forged = forgedOwner({ publicKey: OWNER.publicKey, hostAgentId: "researcher", requestId: "forged-1" });
      const result = await startOutgoingPairingRequest({ url: FORGED_URL, caller, transport: forged.transport });

      expect(result).toMatchObject({ ok: false, reason: "already_requested" });
      const after = resolveA2aClientTarget(grant.grantId);
      expect(after).toMatchObject({ ok: true, target: { cardUrl: GENUINE_ENDPOINT } });
      expect(after.ok && after.target.publication.shareToken).toBe(GENUINE_TOKEN);
      // And nothing else moved either: `already_requested` is decided without
      // writing, so the refusal costs the database nothing at all.
      expect(snapshot()).toEqual(before);
    });
  }
});

describe("a forged link pasted while a genuine request is pending", () => {
  it("leaves that request asking the genuine owner, uncounted, and able to finish", async () => {
    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const started = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    if (!started.ok) {
      throw new Error(`the genuine request was refused: ${started.reason}`);
    }
    const before = snapshot();

    const forged = forgedOwner({ publicKey: OWNER.publicKey, hostAgentId: "researcher", requestId: "forged-2" });
    const result = await startOutgoingPairingRequest({ url: FORGED_URL, caller: AGENT, transport: forged.transport });
    // ANOTHER ORIGIN IS ANOTHER PAIRING (operator, 2026-09-26): the forged link
    // gets a request row of its own, which it cannot prove, and NOTHING of the
    // genuine request's moves. Everything else is as it was.
    if (!result.ok) {
      throw new Error(`the forged link was refused outright: ${result.reason}`);
    }
    expect(result.request.requestId).not.toBe(started.request.requestId);
    expect(result.request.claimed?.origin).toBe("https://evil.example");
    const after = snapshot();
    expect({ ...after, a2a_pairing_requests: [] }).toEqual({ ...before, a2a_pairing_requests: [] });
    expect(after.a2a_pairing_requests).toEqual(expect.arrayContaining(before.a2a_pairing_requests));
    expect(after.a2a_pairing_requests).toHaveLength(before.a2a_pairing_requests.length + 1);

    // Where the genuine request's next poll goes, and about which token.
    const asked: Array<{ origin: string; shareToken: string }> = [];
    const recording: A2aPeerPairingTransport = {
      ...owner.transport,
      pollPairing: async (target, body) => {
        asked.push({ origin: target.origin, shareToken: body.shareToken });
        return await owner.transport.pollPairing(target, body);
      },
    };
    expect(
      await pollOutgoingPairingRequest({ requestId: started.request.requestId, caller: HUMAN, transport: recording }),
    ).toEqual({ ok: true, state: "pending" });
    expect(asked).toEqual([{ origin: "https://acme.example", shareToken: GENUINE_TOKEN }]);
    expect(getA2aPairingRequest(started.request.requestId)?.attempts).toBe(0);

    // And it still finishes, at the genuine address.
    const shown = readOutgoingPairingCode({ requestId: started.request.requestId, caller: HUMAN });
    expect(shown.ok && owner.enter(shown.code)).toBe(true);
    const claimed = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport: recording,
    });
    expect(claimed).toMatchObject({ ok: true, state: "approved", publication: { cardUrl: GENUINE_ENDPOINT } });
  });
});

describe("a claim that is answered `not yet`", () => {
  it("writes nothing: no peer and no publication before the owner's proof", async () => {
    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const started = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    if (!started.ok) {
      throw new Error(`the genuine request was refused: ${started.reason}`);
    }
    const before = snapshot();
    // Only this instance's own peer row: the owner's key names nothing yet.
    expect(before.a2a_peers).toHaveLength(1);
    expect(before.a2a_published_agents).toEqual([]);

    for (const caller of [HUMAN, AGENT]) {
      expect(
        await claimOutgoingPairingRequest({ requestId: started.request.requestId, caller, transport: owner.transport }),
      ).toEqual({ ok: true, state: "pending" });
    }
    expect(snapshot()).toEqual(before);
  });
});

describe("a connection that already has a live grant", () => {
  it("keeps its address and its share token even when a second request for it is PROVED", async () => {
    // The start refuses a link to an agent we are already connected to, so two
    // live requests for one agent are only ever a race. Planted here, with a
    // proof that really verifies, so the guard in the claim is pinned by
    // itself: moving a connection to another address is a person removing it
    // and pairing again, never a side effect of a claim.
    const grant = await connectGenuinely();
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const secret = generateA2aPairingSecret();
    const movedToken = "m".repeat(43);
    const planted = await createA2aPairingRequest({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: self.peer.peerId,
      publicationId: "",
      claimed: {
        origin: "https://moved.example",
        shareToken: movedToken,
        hostAgentId: "researcher",
        peerPublicKey: OWNER.publicKey,
      },
      code: secret,
      remoteRequestId: "owner-request-9",
      expiresAtMs: Date.now() + 600_000,
    });
    const proving: A2aPeerPairingTransport = {
      ...forgedOwner({ publicKey: OWNER.publicKey, hostAgentId: "researcher", requestId: "owner-request-9" }).transport,
      pollPairing: async () => ({
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          state: "approved",
          peerPublicKey: OWNER.publicKey,
          hostAgentId: "researcher",
          proof: a2aPairingProof({
            secret,
            transcript: {
              role: "owner",
              wireVersion: A2A_PAIRING_WIRE_VERSION,
              requesterPublicKey: self.peer.publicKey,
              ownerPublicKey: OWNER.publicKey,
              requestId: "owner-request-9",
              shareToken: movedToken,
              hostAgentId: "researcher",
              returnOrigin: "",
            },
          }),
        },
      }),
    };

    const claimed = await claimOutgoingPairingRequest({
      requestId: planted.requestId,
      caller: HUMAN,
      transport: proving,
    });

    // Proved, so it lands on the registration that exists, and moves nothing.
    expect(claimed).toMatchObject({ ok: true, state: "approved", publication: { cardUrl: GENUINE_ENDPOINT } });
    const after = resolveA2aClientTarget(grant.grantId);
    expect(after).toMatchObject({ ok: true, target: { cardUrl: GENUINE_ENDPOINT } });
    expect(after.ok && after.target.publication.shareToken).toBe(GENUINE_TOKEN);
    expect(listA2aImportedAgents()).toHaveLength(1);
    expect(listA2aGrants({ direction: A2A_OUTGOING_GRANT_DIRECTION })).toHaveLength(1);
  });
});

describe("a forged link under a key and an agent this instance has never seen", () => {
  it("writes its own request row and nothing else, and takes that away when it cannot prove itself", async () => {
    await connectGenuinely();
    const before = snapshot();

    const forged = forgedOwner({ publicKey: FORGER.publicKey, hostAgentId: "helper", requestId: "forged-3" });
    const started = await startOutgoingPairingRequest({ url: FORGED_URL, caller: AGENT, transport: forged.transport });
    if (!started.ok) {
      throw new Error(`the forged request was refused outright: ${started.reason}`);
    }

    // No peer row for the forger's key, no publication row for its agent: a
    // stranger's unsigned word has named nothing in this database.
    const pending = snapshot();
    expect(pending.a2a_peers).toEqual(before.a2a_peers);
    expect(pending.a2a_published_agents).toEqual(before.a2a_published_agents);
    expect(pending.a2a_grants).toEqual(before.a2a_grants);
    expect(pending.a2a_imported_agents).toEqual(before.a2a_imported_agents);
    expect(listA2aPairingRequests().map((row) => row.requestId)).toEqual([started.request.requestId]);

    // It says `approved` and cannot prove it. Its polls go where ITS link led.
    for (let attempt = 1; attempt <= A2A_PAIRING_CODE_MAX_ATTEMPTS; attempt += 1) {
      const claimed = await claimOutgoingPairingRequest({
        requestId: started.request.requestId,
        caller: AGENT,
        transport: forged.transport,
      });
      expect(claimed).toMatchObject({
        ok: false,
        reason: attempt === A2A_PAIRING_CODE_MAX_ATTEMPTS ? "peer_unproven_ended" : "peer_unproven",
      });
    }
    expect(forged.polls[0]).toEqual({ origin: "https://evil.example", shareToken: FORGED_TOKEN });
    expect(listA2aImportedAgents()).toHaveLength(1);
    // Byte for byte what it was before the link was pasted.
    expect(snapshot()).toEqual(before);
  });
});

/**
 * WHAT "THE SAME PAIRING" IS: the claimed key, the agent and the ORIGIN the
 * pasted link led to (operator, 2026-09-26).
 *
 * On the key and the agent alone, both of which are the reply's unsigned word,
 * a forged link that named a friend's key and agent and was pasted FIRST
 * answered the genuine paste `already_requested` until the forged row burned or
 * expired, ten minutes at most. No breach, and a person who could not pair with
 * their friend for ten minutes without any way to see why.
 */
describe("the same pairing is the key, the agent and the link's origin", () => {
  it("does not let a forged link from another origin, pasted first, block the genuine one", async () => {
    const forged = forgedOwner({ publicKey: OWNER.publicKey, hostAgentId: "researcher", requestId: "forged-4" });
    const first = await startOutgoingPairingRequest({ url: FORGED_URL, caller: AGENT, transport: forged.transport });
    expect(first.ok).toBe(true);

    // The genuine paste is its own pairing, and it finishes at the genuine address.
    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const genuine = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    if (!genuine.ok) {
      throw new Error(`the genuine request was blocked: ${genuine.reason}`);
    }
    expect(genuine.request.claimed?.origin).toBe("https://acme.example");
    const shown = readOutgoingPairingCode({ requestId: genuine.request.requestId, caller: HUMAN });
    expect(shown.ok && owner.enter(shown.code)).toBe(true);
    const claimed = await claimOutgoingPairingRequest({
      requestId: genuine.request.requestId,
      caller: HUMAN,
      transport: owner.transport,
    });
    expect(claimed).toMatchObject({ ok: true, state: "approved", publication: { cardUrl: GENUINE_ENDPOINT } });
    expect(listA2aImportedAgents()).toHaveLength(1);
  });

  it("does not let a forged link that QUOTES the genuine token from another origin block it either", async () => {
    // The check before the network call, which keys on the pasted link: the
    // token alone is a string a forger who once saw the link can copy.
    const quoting = `https://evil.example/__a2a__/share/${GENUINE_TOKEN}`;
    const forged = forgedOwner({ publicKey: OWNER.publicKey, hostAgentId: "researcher", requestId: "forged-5" });
    expect((await startOutgoingPairingRequest({ url: quoting, caller: AGENT, transport: forged.transport })).ok).toBe(
      true,
    );

    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const genuine = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    expect(genuine).toMatchObject({ ok: true, request: { claimed: { origin: "https://acme.example" } } });
    // It reached the genuine owner, which is the only way a code can come of it.
    expect(owner.bodies.request).toHaveLength(1);
  });

  it("still takes the same link pasted twice, in two spellings, as one pairing", async () => {
    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const first = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    if (!first.ok) {
      throw new Error(`the genuine request was refused: ${first.reason}`);
    }
    for (const again of [GENUINE_URL, `https://ACME.example:443/__a2a__/share/${GENUINE_TOKEN}/?from=chat`]) {
      expect(await startOutgoingPairingRequest({ url: again, caller: HUMAN, transport: owner.transport })).toEqual({
        ok: false,
        reason: "already_requested",
        requestId: first.request.requestId,
      });
    }
    // Caught before the network call: the owner was asked once.
    expect(owner.bodies.request).toHaveLength(1);
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("still takes a second link at the same origin, naming the same key and agent, as the same pairing", async () => {
    // Two links to one agent (a person was sent the link twice, once after a
    // rotation their side never saw): they meet at the check after the reply.
    const owner = honestA2aOwner({ keys: OWNER, hostAgentId: "researcher" });
    const first = await startOutgoingPairingRequest({ url: GENUINE_URL, caller: HUMAN, transport: owner.transport });
    if (!first.ok) {
      throw new Error(`the genuine request was refused: ${first.reason}`);
    }
    const second = `https://acme.example/__a2a__/share/${"s".repeat(43)}`;
    expect(await startOutgoingPairingRequest({ url: second, caller: HUMAN, transport: owner.transport })).toEqual({
      ok: false,
      reason: "already_requested",
      requestId: first.request.requestId,
    });
    expect(listA2aPairingRequests()).toHaveLength(1);
  });
});
