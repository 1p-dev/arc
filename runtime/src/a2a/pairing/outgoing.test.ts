/**
 * The requester's half, against the real store and a fake owner.
 *
 * The owner is faked rather than booted because what is under test is what
 * THIS side does with what it gets back, and the owner's own half has its own
 * file. The HONEST fake does what the real owner does with the real proof
 * functions: it keeps the latest proof it was sent, checks an entered secret
 * against it over the pairing AS IT SEES IT, and answers an approved status
 * with a proof of its own. Everything else in this file is something that is
 * not that owner, answering the same link.
 *
 * THE CASES THAT BITE are under "a link that leads somewhere else": whatever
 * answers it says `approved` with no proof, with junk, with OUR OWN proof
 * echoed back, and with a genuine proof from another pairing, and each time
 * nothing is imported, by a person or by an agent. That is the whole of what
 * pairing wire 4 is for.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { listAgentEntries } from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { createProject, linkEntity, listLinksForProject, listProjectsForEntity } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  formatA2aPairingSecret,
  generateA2aPairingSecret,
  normalizeA2aPairingSecret,
} from "../pairing-code.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, listA2aGrants, listA2aImportedAgents } from "../store/grants.js";
import {
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
} from "../store/pairing-requests.js";
import { listA2aPeers, upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import {
  claimOutgoingPairingRequest,
  pollOutgoingPairingRequest,
  readOutgoingPairingCode,
  startOutgoingPairingRequest,
} from "./outgoing.js";
import { honestA2aOwner as honestOwnerWithKeys } from "./pairing.test-helpers.js";
import type { A2aPeerPairingTransport } from "./peer-client.js";
import { a2aPairingProof } from "./proof.js";
import { registerImportedAgent } from "./register-imported.js";

const OWNER = createA2aTestKeys();
const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const AGENT: A2aPairingCaller = { kind: "agent" };
// A share link as `share-token.ts` mints them: 43 base64url characters, and
// nothing in the path that names an agent.
const SHARE_TOKEN = "r".repeat(43);
const SHARE_URL = `https://acme.example/__a2a__/share/${SHARE_TOKEN}`;
const OTHER_SHARE_URL = `https://acme.example/__a2a__/share/${"s".repeat(43)}`;

let env: A2aTestEnvironment;

/** The honest owner, under this file's one owner key. */
function honestOwner(options?: Omit<Parameters<typeof honestOwnerWithKeys>[0], "keys">) {
  return honestOwnerWithKeys({ keys: OWNER, ...options });
}

/** The code this side's person would copy out, as the page shows it. */
function shownCode(requestId: string, caller: A2aPairingCaller = HUMAN): string {
  const shown = readOutgoingPairingCode({ requestId, caller });
  if (!shown.ok) {
    throw new Error(`no code to show: ${shown.reason}`);
  }
  return shown.code;
}

async function start(transport: A2aPeerPairingTransport, caller: A2aPairingCaller = HUMAN, url = SHARE_URL) {
  const started = await startOutgoingPairingRequest({ url, caller, transport });
  if (!started.ok) {
    throw new Error(`the request was refused: ${started.reason} ${started.detail ?? ""}`);
  }
  return started;
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-pairing-outgoing-");
});

afterEach(() => {
  env.dispose();
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
});

describe("what the requester does with a reply it cannot trust", () => {
  function owner(reply: Record<string, unknown>): A2aPeerPairingTransport {
    return {
      requestPairing: async () => ({ ok: true, reply: reply as never }),
      provePairing: async () => ({ ok: true, reply: reply as never }),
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

  it("refuses a key that has an id and is not an Ed25519 key, rather than throwing out of the proof", async () => {
    // The key id is a hash of whatever bytes arrived, so ten bytes have one.
    // The transcript wants thirty-two, and that throw is a refusal too.
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: owner({
        v: A2A_PAIRING_WIRE_VERSION,
        requestId: "r1",
        expiresAtMs: Date.now() + 1000,
        peerPublicKey: Buffer.alloc(10, 7).toString("base64url"),
        hostAgentId: "researcher",
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
    expect(listA2aPairingRequests()).toHaveLength(0);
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
        provePairing: async () => ({ ok: false, reason: "destination_not_allowed" }),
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

  it("refuses a reply with no expiry rather than throwing out of the call", async () => {
    // `Math.min(undefined, x)` is NaN, the column is NOT NULL, and the insert
    // threw `NOT NULL constraint failed: a2a_pairing_requests.expires_at` out
    // of this function and out of the RPC behind it. It is a refusal, like the
    // three sibling fields the skew fix already checked.
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: owner({
        v: A2A_PAIRING_WIRE_VERSION,
        requestId: "owner-request-1",
        peerPublicKey: OWNER.publicKey,
        hostAgentId: "researcher",
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
    expect(listA2aPairingRequests()).toHaveLength(0);
  });

  it("takes the agent id the owner answered with, and builds the protocol endpoint from it", async () => {
    // There is no local refusal: a token link names no agent, so there is
    // nothing local to compare a reply with. What the row must get right is
    // that the endpoint is built from the pasted ORIGIN and the answered id,
    // never from anything else the peer sent. A reply that LIES about the id is
    // caught by the proofs, below.
    //
    // AND IT IS A ROW ONLY ONCE IT IS PROVED. Until then the id, the origin and
    // the token are facts on the request and name no publication
    // (`outgoing.forged-link.test.ts` holds that line).
    const owner = honestOwner({ hostAgentId: "admin-bot" });
    const started = await start(owner.transport);
    expect(started.request.publicationId).toBe("");
    expect(started.request.claimed).toMatchObject({
      origin: "https://acme.example",
      shareToken: SHARE_TOKEN,
      hostAgentId: "admin-bot",
      peerPublicKey: OWNER.publicKey,
    });
    expect(owner.enter(shownCode(started.request.requestId))).toBe(true);
    const claimed = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport: owner.transport,
    });
    expect(claimed).toMatchObject({
      ok: true,
      publication: { cardUrl: "https://acme.example/__a2a__/agent/admin-bot", shareToken: SHARE_TOKEN },
    });
  });
});

describe("the secret this side mints", () => {
  it("never crosses: the request carries nothing of it, and the proof is a MAC and not the secret", async () => {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://asking.example";
    const owner = honestOwner();
    const started = await start(owner.transport);
    const code = shownCode(started.request.requestId);
    const secret = normalizeA2aPairingSecret(code) ?? "";
    expect(secret).toHaveLength(30);

    expect(owner.bodies.request).toHaveLength(1);
    expect(owner.bodies.prove).toHaveLength(1);
    // The request is sent BEFORE the secret exists, and says so by its fields.
    expect(Object.keys(owner.bodies.request[0]).toSorted()).toEqual(["publicKey", "returnOrigin", "shareToken", "v"]);
    expect(Object.keys(owner.bodies.prove[0]).toSorted()).toEqual([
      "proof",
      "publicKey",
      "requestId",
      "shareToken",
      "v",
    ]);
    expect(owner.bodies.prove[0].proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const sent = JSON.stringify(owner.bodies);
    expect(sent).not.toContain(secret);
    expect(sent).not.toContain(code);
    // And it is the proof of THAT secret, over the pairing as the owner holds
    // it: the owner's person enters the code and it verifies.
    expect(owner.enter(generateA2aPairingSecret())).toBe(false);
    expect(owner.enter(code)).toBe(true);
  });

  it("is not on the row any caller can list, and is not in what the start returns", async () => {
    const started = await start(honestOwner().transport);
    const secret = normalizeA2aPairingSecret(shownCode(started.request.requestId)) ?? "";
    expect(started.request.holdsCode).toBe(true);
    expect(JSON.stringify(started)).not.toContain(secret);
    expect(JSON.stringify(listA2aPairingRequests())).not.toContain(secret);
    expect(JSON.stringify(getA2aPairingRequest(started.request.requestId))).not.toContain(secret);
  });

  it("keeps nothing when the proof does not land, and the next attempt simply works", async () => {
    // Wire 3 had to carry an ephemeral key across attempts, because the owner
    // kept the FIRST commitment and a retry with a fresh one was refused for
    // ten minutes (the key-binding review's D5). The owner keeps the LATEST
    // proof now, so there is nothing to carry and nothing to wedge.
    const owner = honestOwner();
    let proves = 0;
    const flaky: A2aPeerPairingTransport = {
      ...owner.transport,
      provePairing: async (target, body) => {
        proves += 1;
        const kept = await owner.transport.provePairing(target, body);
        // The proof LANDED and the reply was lost: the worst case, because the
        // owner now holds a proof for a secret nobody will ever see.
        return proves === 1 ? { ok: false, reason: "unreachable", detail: "the network dropped" } : kept;
      },
    };
    const first = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: flaky });
    expect(first).toMatchObject({ ok: false, reason: "peer_refused" });
    expect(listA2aPairingRequests()).toHaveLength(0);

    const second = await start(flaky);
    expect(listA2aPairingRequests()).toHaveLength(1);
    expect(owner.bodies.prove[0].proof).not.toBe(owner.bodies.prove[1].proof);
    // The code the person is shown is the one the owner's proof is for.
    expect(owner.enter(shownCode(second.request.requestId))).toBe(true);
  });

  it("says so at once when the owner has no request waiting, instead of showing a code for nothing", async () => {
    // A replaced link, or a token the owner never published: it answers those
    // like a real one up to here, and `unknown` to the proof.
    const owner = honestOwner();
    const result = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      transport: {
        ...owner.transport,
        provePairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "unknown" } }),
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "peer_refused" });
    expect(listA2aPairingRequests()).toHaveLength(0);
  });

  it("proves over the return address it SENT, so a reconfigured public URL does not read as an attack", async () => {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://asking.example";
    const owner = honestOwner();
    const started = await start(owner.transport);
    expect(owner.bodies.request[0].returnOrigin).toBe("https://asking.example");
    expect(owner.enter(shownCode(started.request.requestId))).toBe(true);

    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://moved.example";
    const claimed = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport: owner.transport,
    });
    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    // And the grant records what the owner was told, not what is configured now.
    expect(listA2aGrants({ direction: "import" })[0]?.returnOrigin).toBe("https://asking.example");
  });
});

describe("startOutgoingPairingRequest", () => {
  it("refuses a second request for a target that already has a live one", async () => {
    const transport = honestOwner().transport;
    const first = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, label: "acme", transport });
    expect(first.ok).toBe(true);

    const again = await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, label: "acme", transport });

    // A second attempt would mint a second secret and overwrite the proof the
    // owner holds, so the code this side's person ALREADY SENT would stop
    // working and every try with it would cost the owner's person one of five.
    // A double click, a retry after a slow first attempt or a second tab all
    // reach this, and neither person could see why the code is refused.
    expect(again).toMatchObject({ ok: false, reason: "already_requested" });
    if (!again.ok) {
      // And it says WHICH request is the live one, so the page can show the
      // code the other side is actually waiting for.
      expect(again.requestId).toBe(first.ok ? first.request.requestId : undefined);
    }
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("sends the other side no label, and keeps our person's word for them here", async () => {
    // The label is what OUR person calls the instance they are pairing with.
    // Sent, the owner stored it as the name of US, and two instances paired
    // both ways ended up calling each other by the same word.
    const owner = honestOwner();
    const started = await startOutgoingPairingRequest({
      url: SHARE_URL,
      caller: HUMAN,
      label: "Frank's box",
      transport: owner.transport,
    });
    expect(started.ok).toBe(true);
    expect(owner.bodies.request[0]).not.toHaveProperty("label");

    if (!started.ok) {
      return;
    }
    expect(owner.enter(shownCode(started.request.requestId))).toBe(true);
    const claimed = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: HUMAN,
      transport: owner.transport,
    });
    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    expect(listA2aPeers().find((peer) => !peer.isSelf)?.label).toBe("Frank's box");
  });

  it("does not ask the owner twice", async () => {
    const owner = honestOwner();
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: owner.transport });
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport: owner.transport });
    // The refusal is local: a duplicate paste costs the other instance nothing,
    // including a rate-limit attempt, and the proof it holds is not rewritten.
    expect(owner.bodies.request).toHaveLength(1);
    expect(owner.bodies.prove).toHaveLength(1);
  });

  it("keeps the code the first request minted", async () => {
    const transport = honestOwner().transport;
    const first = await start(transport);
    const code = shownCode(first.request.requestId);
    await startOutgoingPairingRequest({ url: SHARE_URL, caller: HUMAN, transport });
    expect(shownCode(first.request.requestId)).toBe(code);
  });
});

describe("the code an agent may read", () => {
  it("is the same string a person reads, for a request this instance made", async () => {
    const started = await start(honestOwner().transport, AGENT);
    const forAgent = shownCode(started.request.requestId, AGENT);
    expect(forAgent).toBe(shownCode(started.request.requestId, HUMAN));
    // Six groups of five, as a person sees it; thirty characters underneath.
    expect(forAgent).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){5}$/);
    expect(forAgent).toBe(formatA2aPairingSecret(normalizeA2aPairingSecret(forAgent) ?? ""));
  });

  it("is never the code of a request somebody made of US, for an agent or for a person", async () => {
    // The owner's row. It holds no secret at all, only proofs, so there is
    // nothing to read, and the direction is refused before anything is looked
    // at: the two together are why an agent that can show a code is still
    // nowhere near entering one.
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
      expiresAtMs: Date.now() + 600_000,
    });
    // AND ONE THAT WRONGLY HOLDS A PLAINTEXT CODE, which no owner row does.
    // It is here so the DIRECTION check is pinned by itself: against the row
    // above, deleting that check changes nothing anybody can see.
    const planted = await createA2aPairingRequest({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      code: generateA2aPairingSecret(),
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
    const started = await start(honestOwner().transport, AGENT);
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

describe("an asking request the build before made", () => {
  it("shows no code and cannot be polled or claimed, for a person or an agent", async () => {
    // It named a publication row and kept none of what the link claimed. There
    // is nowhere to ask about it and nothing to prove it from, so every door
    // answers as for an id that never existed (`store/pairing-requests.test.ts`
    // holds the row's side of this, and its pruning).
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const before = await createA2aPairingRequest({
      direction: "import",
      granteePeerId: self.peer.peerId,
      publicationId: "a-publication-row-that-build-wrote",
      code: generateA2aPairingSecret(),
      remoteRequestId: "owner-request-1",
      expiresAtMs: Date.now() + 600_000,
    });
    const owner = honestOwner();
    for (const caller of [HUMAN, AGENT]) {
      expect(readOutgoingPairingCode({ requestId: before.requestId, caller })).toEqual({
        ok: false,
        reason: "unknown_request",
      });
      expect(
        await pollOutgoingPairingRequest({ requestId: before.requestId, caller, transport: owner.transport }),
      ).toEqual({ ok: false, reason: "unknown_request" });
      expect(
        await claimOutgoingPairingRequest({ requestId: before.requestId, caller, transport: owner.transport }),
      ).toEqual({ ok: false, reason: "unknown_request" });
    }
    expect(listA2aPairingRequests()).toEqual([]);
    expect(listA2aImportedAgents()).toEqual([]);
  });
});

describe("a genuine pairing", () => {
  it("imports nothing for anybody while nobody has entered the code", async () => {
    const transport = honestOwner().transport;
    const started = await start(transport, AGENT);
    for (const caller of [AGENT, HUMAN]) {
      expect(await pollOutgoingPairingRequest({ requestId: started.request.requestId, caller, transport })).toEqual({
        ok: true,
        state: "pending",
      });
      expect(await claimOutgoingPairingRequest({ requestId: started.request.requestId, caller, transport })).toEqual({
        ok: true,
        state: "pending",
      });
    }
    expect(listA2aImportedAgents()).toHaveLength(0);
    expect(listA2aPairingRequests()).toHaveLength(1);
  });

  it("reports the approval once it is PROVED, imports on the claim, and the same claim twice is one roster row", async () => {
    const owner = honestOwner();
    const started = await start(owner.transport);
    const requestId = started.request.requestId;
    expect(owner.enter(shownCode(requestId))).toBe(true);

    // The poll is a report: it says yes and registers nothing.
    expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport: owner.transport })).toEqual({
      ok: true,
      state: "approved",
    });
    expect(listA2aImportedAgents()).toHaveLength(0);
    expect(listA2aPairingRequests()).toHaveLength(1);
    expect(getA2aPairingRequest(requestId)?.attempts).toBe(0);

    const first = await claimOutgoingPairingRequest({ requestId, caller: HUMAN, transport: owner.transport });
    expect(first).toMatchObject({ ok: true, state: "approved" });
    expect(listA2aImportedAgents()).toHaveLength(1);

    // The request is consumed, so a second press has nothing to act on and
    // leaves exactly one roster row rather than a second.
    const again = await claimOutgoingPairingRequest({ requestId, caller: HUMAN, transport: owner.transport });
    expect(again).toMatchObject({ ok: false, reason: "unknown_request" });
    expect(listA2aImportedAgents()).toHaveLength(1);
  });

  it("lets this instance's own agent finish it, which is safe now BECAUSE of the proof", async () => {
    // Operator ruling, 2026-09-21: entering the code is the only manual step,
    // so a claim is management and an agent may make it. For a day that was a
    // stated cost (an agent acting on an unsigned `approved`); the cases below
    // are what took the cost away.
    const owner = honestOwner();
    const started = await start(owner.transport, AGENT);
    const requestId = started.request.requestId;
    expect(owner.enter(shownCode(requestId, AGENT))).toBe(true);
    expect(await claimOutgoingPairingRequest({ requestId, caller: AGENT, transport: owner.transport })).toMatchObject({
      ok: true,
      state: "approved",
    });
    expect(listA2aImportedAgents()).toHaveLength(1);
  });
});

describe("the project an import is filed in", () => {
  /** A pairing the other side has approved, ready for this side to claim. */
  async function approvedRequest(caller: A2aPairingCaller = HUMAN) {
    const owner = honestOwner();
    const started = await start(owner.transport, caller);
    const requestId = started.request.requestId;
    expect(owner.enter(shownCode(requestId, caller))).toBe(true);
    return { requestId, transport: owner.transport };
  }

  /** Roster entries that stand for an import, by id. */
  function importedRosterEntries(): string[] {
    return listAgentEntries(loadConfig())
      .filter((entry) => (entry as { runtime?: { type?: string } }).runtime?.type === "a2a")
      .map((entry) => entry.id);
  }

  function projectsOf(localAgentId: string): string[] {
    return listProjectsForEntity("agent", localAgentId).map((project) => project.id);
  }

  it("files the agent in the project the claim names, and the project's own agent list shows it", async () => {
    // The operator's report of 2026-09-23: imported from a chat in their own
    // project, the agent turned up in the default one.
    const project = createProject({ name: "Acme" });
    const { requestId, transport } = await approvedRequest();
    const claimed = await claimOutgoingPairingRequest({ requestId, caller: HUMAN, transport, projectId: project.id });
    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    const localAgentId = claimed.ok && claimed.state === "approved" ? claimed.imported.localAgentId : "";
    expect(projectsOf(localAgentId)).toEqual([project.id]);
    expect(listLinksForProject(project.id, "agent").map((link) => link.entityId)).toContain(localAgentId);
    expect(listLinksForProject(DEFAULT_PROJECT_ID, "agent").map((link) => link.entityId)).not.toContain(localAgentId);
  });

  it("lets an agent file it in a project it belongs to", async () => {
    const project = createProject({ name: "Acme" });
    linkEntity("agent", "helper", project.id);
    const agent: A2aPairingCaller = { kind: "agent", agentId: "helper" };
    const { requestId, transport } = await approvedRequest(agent);
    const claimed = await claimOutgoingPairingRequest({ requestId, caller: agent, transport, projectId: project.id });
    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    expect(claimed.ok && claimed.state === "approved" && projectsOf(claimed.imported.localAgentId)).toEqual([
      project.id,
    ]);
  });

  it("refuses a project that does not exist, or one an agent caller is not in, and imports nothing", async () => {
    const foreign = createProject({ name: "Finance" });
    const refusals: Array<{ caller: A2aPairingCaller; projectId: string }> = [
      { caller: HUMAN, projectId: "no-such-project" },
      { caller: { kind: "agent", agentId: "helper" }, projectId: foreign.id },
      // An agent the runner could not name belongs to nothing.
      { caller: AGENT, projectId: foreign.id },
    ];
    for (const { caller, projectId } of refusals) {
      const { requestId, transport } = await approvedRequest(caller);
      expect(await claimOutgoingPairingRequest({ requestId, caller, transport, projectId })).toEqual({
        ok: false,
        reason: "unknown_project",
      });
      // Refused before anything was asked or written: the request is still
      // there to claim from the right project, and nothing is on the roster.
      expect(getA2aPairingRequest(requestId)).not.toBeNull();
      await deleteA2aPairingRequest(requestId);
    }
    expect(listA2aImportedAgents()).toHaveLength(0);
    expect(listA2aGrants()).toHaveLength(0);
    expect(importedRosterEntries()).toEqual([]);
  });

  it("files it nowhere when no project is named, which the default project picks up as before", async () => {
    const { requestId, transport } = await approvedRequest();
    const claimed = await claimOutgoingPairingRequest({ requestId, caller: HUMAN, transport });
    expect(claimed).toMatchObject({ ok: true, state: "approved" });
    expect(claimed.ok && claimed.state === "approved" && projectsOf(claimed.imported.localAgentId)).toEqual([]);
  });

  it("does not move an agent that is already imported when it is claimed again from another project", async () => {
    const first = createProject({ name: "Acme" });
    const second = createProject({ name: "Finance" });
    const keys = createA2aTestKeys();
    const peer = await upsertA2aPeer({ publicKey: keys.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: "peer_self",
      publicationId: publication.publicationId,
      state: "active",
    });
    const made = await registerImportedAgent({ grantId: grant.grantId, peer, publication, projectId: first.id });
    const again = await registerImportedAgent({ grantId: grant.grantId, peer, publication, projectId: second.id });
    expect(again).toEqual({ registration: made.registration, created: false });
    expect(projectsOf(made.registration.localAgentId)).toEqual([first.id]);
  });

  it("leaves no agent behind when filing it fails, rather than one in the default project", async () => {
    // The claim checks the project first, so this is the project going away
    // between that check and the write. The mapping and the membership are one
    // transaction, and the roster entry written before them is taken back.
    const keys = createA2aTestKeys();
    const peer = await upsertA2aPeer({ publicKey: keys.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: "peer_self",
      publicationId: publication.publicationId,
      state: "active",
    });
    await expect(
      registerImportedAgent({ grantId: grant.grantId, peer, publication, projectId: "gone-project" }),
    ).rejects.toThrow();
    expect(listA2aImportedAgents()).toHaveLength(0);
    expect(importedRosterEntries()).toEqual([]);
  });
});

/** What whatever answered the link has seen by the time it is asked for a proof. */
type SeenByTheLink = { ourProof: string; ourPublicKey: string; itsPublicKey: string };

const ATTACKER_REQUEST_ID = "attacker-request-1";

/**
 * Whatever answers a link that does not lead to the friend's installation.
 *
 * It never relays to the real owner. It answers `pair/request` with its own
 * long-term key, answers `pair/prove` politely, and answers `pair/status` with
 * `approved` the moment it is asked -- which is what it can do to anybody who
 * was handed a link it controls, and under wire 3 it was enough. Every field is
 * the shape the real owner sends. `proofFor` is what it puts where the owner's
 * proof goes, given everything it has seen.
 */
function attackerThatOwnsTheLink(proofFor: (seen: SeenByTheLink) => string | undefined): A2aPeerPairingTransport {
  const keys = createA2aTestKeys();
  const seen: SeenByTheLink = { ourProof: "", ourPublicKey: "", itsPublicKey: keys.publicKey };
  return {
    requestPairing: async (_target, body) => {
      seen.ourPublicKey = body.publicKey;
      return {
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: ATTACKER_REQUEST_ID,
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: keys.publicKey,
          hostAgentId: "researcher",
        },
      };
    },
    provePairing: async (_target, body) => {
      seen.ourProof = body.proof;
      return { ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } };
    },
    pollPairing: async () => {
      const proof = proofFor(seen);
      return {
        ok: true,
        reply: {
          v: A2A_PAIRING_WIRE_VERSION,
          state: "approved",
          peerPublicKey: keys.publicKey,
          hostAgentId: "researcher",
          ...(proof === undefined ? {} : { proof }),
        },
      };
    },
  };
}

describe("a link that leads somewhere else", () => {
  /** Everything it can put where the owner's proof goes, without the secret. */
  const forgeries: Array<[string, (seen: SeenByTheLink) => string | undefined]> = [
    ["says approved with no proof at all, as a wire 3 owner would", () => undefined],
    ["says approved with junk where the proof goes", () => Buffer.alloc(32, 9).toString("base64url")],
    ["says approved with a proof that is not the shape of one", () => "approved"],
    // THE CHEAPEST REAL ATTACK: it needs no secret and no key of anybody's.
    ["echoes OUR OWN proof back as the owner's", (seen) => seen.ourProof],
    [
      "makes a proof over exactly the right transcript, under a secret it had to guess",
      (seen) =>
        a2aPairingProof({
          secret: generateA2aPairingSecret(),
          transcript: {
            role: "owner",
            wireVersion: A2A_PAIRING_WIRE_VERSION,
            requesterPublicKey: seen.ourPublicKey,
            ownerPublicKey: seen.itsPublicKey,
            requestId: ATTACKER_REQUEST_ID,
            shareToken: SHARE_TOKEN,
            hostAgentId: "researcher",
            returnOrigin: "",
          },
        }),
    ],
  ];

  for (const [what, proofFor] of forgeries) {
    it(`imports nothing when it ${what}`, async () => {
      const transport = attackerThatOwnsTheLink(proofFor);
      const started = await start(transport, AGENT);
      const requestId = started.request.requestId;

      // The page's poll does not even REPORT the approval...
      expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport })).toMatchObject({
        ok: false,
        reason: "peer_unproven",
      });
      // ...and neither an agent's claim nor a person's press imports anything.
      for (const caller of [AGENT, HUMAN]) {
        expect(await claimOutgoingPairingRequest({ requestId, caller, transport })).toMatchObject({
          ok: false,
          reason: "peer_unproven",
        });
      }
      expect(listA2aImportedAgents()).toHaveLength(0);
      expect(listA2aGrants()).toHaveLength(0);
      // Each of the three was counted, on OUR row.
      expect(getA2aPairingRequest(requestId)?.attempts).toBe(3);
    });
  }

  it("ends the request after a few, and then there is nothing left to claim", async () => {
    const transport = attackerThatOwnsTheLink(() => undefined);
    const started = await start(transport);
    const requestId = started.request.requestId;
    for (let miss = 1; miss < A2A_PAIRING_CODE_MAX_ATTEMPTS; miss += 1) {
      expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport })).toMatchObject({
        ok: false,
        reason: "peer_unproven",
      });
    }
    expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport })).toMatchObject({
      ok: false,
      reason: "peer_unproven_ended",
    });
    expect(listA2aPairingRequests()).toHaveLength(0);
    expect(await claimOutgoingPairingRequest({ requestId, caller: AGENT, transport })).toMatchObject({
      ok: false,
      reason: "unknown_request",
    });
    expect(readOutgoingPairingCode({ requestId, caller: HUMAN })).toEqual({ ok: false, reason: "unknown_request" });
    expect(listA2aImportedAgents()).toHaveLength(0);
  });

  it("never puts the code in the refusal it hands back", async () => {
    const transport = attackerThatOwnsTheLink(() => undefined);
    const started = await start(transport);
    const code = shownCode(started.request.requestId);
    const refused = await claimOutgoingPairingRequest({
      requestId: started.request.requestId,
      caller: AGENT,
      transport,
    });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain(code);
    expect(JSON.stringify(refused)).not.toContain(normalizeA2aPairingSecret(code) ?? "");
  });

  it("refuses a REPLAYED approval: a genuine one, captured from another pairing", async () => {
    // Pairing one is genuine and completes. Its approved answer, proof and all,
    // is then given as the answer to pairing two. It is a real proof by the
    // real owner, and it is over another request under another secret.
    const first = honestOwner({ requestId: "owner-request-1" });
    const one = await start(first.transport);
    expect(first.enter(shownCode(one.request.requestId))).toBe(true);
    expect(
      await claimOutgoingPairingRequest({
        requestId: one.request.requestId,
        caller: HUMAN,
        transport: first.transport,
      }),
    ).toMatchObject({ ok: true, state: "approved" });
    const captured = first.lastApproval();
    expect(captured?.proof).toBeTruthy();

    const second = honestOwner({ requestId: "owner-request-2", hostAgentId: "planner" });
    const two = await start(second.transport, HUMAN, OTHER_SHARE_URL);
    const replaying: A2aPeerPairingTransport = {
      ...second.transport,
      pollPairing: async () => ({ ok: true, reply: { ...captured!, hostAgentId: "planner" } }),
    };
    expect(
      await claimOutgoingPairingRequest({ requestId: two.request.requestId, caller: AGENT, transport: replaying }),
    ).toMatchObject({ ok: false, reason: "peer_unproven" });
    expect(getA2aPairingRequest(two.request.requestId)?.attempts).toBe(1);
    expect(listA2aImportedAgents()).toHaveLength(1);
  });
});

describe("something in the middle of a genuine link", () => {
  it("cannot swap the owner's key: the friend's correct code is refused over there, and nothing verifies here", async () => {
    // It shows US its own key in the reply, and relays everything else to the
    // real owner untouched. We prove over the key we were shown; the real owner
    // verifies over its own.
    const middle = createA2aTestKeys();
    const owner = honestOwner({ shows: { peerPublicKey: middle.publicKey } });
    const started = await start(owner.transport);
    const requestId = started.request.requestId;
    expect(owner.enter(shownCode(requestId))).toBe(false);
    expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport: owner.transport })).toEqual({
      ok: true,
      state: "pending",
    });
    expect(listA2aImportedAgents()).toHaveLength(0);
  });

  it("cannot rename the agent: a reply that names another one breaks the proof at the owner", async () => {
    // The key-binding review's D4, measured then: pasted `researcher`, imported
    // `admin-bot`. Now the friend's correct code is refused instead.
    const owner = honestOwner({ hostAgentId: "researcher", shows: { hostAgentId: "admin-bot" } });
    const started = await start(owner.transport);
    expect(owner.enter(shownCode(started.request.requestId))).toBe(false);
  });
});

describe("the key the peer answers in", () => {
  it("refuses an approval in a key the request reply never carried", async () => {
    const owner = honestOwner();
    const started = await start(owner.transport);
    const requestId = started.request.requestId;
    expect(owner.enter(shownCode(requestId))).toBe(true);
    const swapped = createA2aTestKeys();
    const transport: A2aPeerPairingTransport = {
      ...owner.transport,
      pollPairing: async (target, body) => {
        const answered = await owner.transport.pollPairing(target, body);
        return answered.ok ? { ok: true, reply: { ...answered.reply, peerPublicKey: swapped.publicKey } } : answered;
      },
    };

    // Our proof was made over the key in the REQUEST reply. An approval
    // arriving in another name is a rotation nobody approved or somebody in the
    // middle, and both stop here rather than at the roster.
    expect(await pollOutgoingPairingRequest({ requestId, caller: HUMAN, transport })).toMatchObject({
      ok: false,
      reason: "peer_key_changed",
    });
    expect(await claimOutgoingPairingRequest({ requestId, caller: HUMAN, transport })).toMatchObject({
      ok: false,
      reason: "peer_key_changed",
    });
    expect(listA2aImportedAgents()).toHaveLength(0);
  });
});
