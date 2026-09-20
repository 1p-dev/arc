import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * A person in the path breaks the chain; an agent-to-agent exchange does not.
 *
 * THE ONE THAT BITES is `an operator can keep talking past the bound`. Without
 * the reset the chain's durable home never clears, so in a direct chat every
 * message the operator types takes a hop and the twenty-ninth is refused for
 * ever -- and it would pass every test that only sends a handful of messages.
 * So this file walks the bound rather than trusting the arithmetic.
 *
 * Against the REAL store: the rows, the conditional UPDATE that makes two racing
 * sends unable to take one hop, and the bound itself are all product here. Only
 * the temp database is a fixture.
 */

import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { getA2aContext, openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";
import { resetA2aChainsForLocalTurn, resolveA2aLocalActor, takeA2aOutboundHop } from "./local-actor.js";

const REMOTE = createA2aTestKeys();
const SESSION_KEY = "agent:acme-researcher:main";

let env: A2aTestEnvironment;

/**
 * ONE grant carrying however many conversations, which is the real shape: a
 * grant is the approved connection to a published agent, and the operator opens
 * as many chats with it as they like. The store enforces that -- a second grant
 * with the same direction, grantee and publication is refused -- so a fixture
 * that opened one per conversation was describing something that cannot happen.
 */
let grantId: string | undefined;

async function grant(): Promise<string> {
  if (grantId) {
    return grantId;
  }
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const created = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  grantId = created.grantId;
  return grantId;
}

async function openConversation(peerContextId = "ctx-1"): Promise<string> {
  const context = await openA2aContext({
    grantId: await grant(),
    role: "client",
    peerContextId,
    localSessionKey: SESSION_KEY,
    localAgentId: "acme-researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return context.contextKey;
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-local-actor-");
  grantId = undefined;
});

afterEach(() => {
  env.dispose();
});

describe("who is speaking decides whether the chain survives", () => {
  it("reads a person off the input provenance and nothing else", () => {
    expect(resolveA2aLocalActor({ kind: "external_user" })).toBe("local_human");
    // Not a person: another local agent, the runtime itself, and -- the one
    // worth naming -- a peer, whose author may well be a human on the other
    // instance. A remote human is inside the bound, not outside it.
    expect(resolveA2aLocalActor({ kind: "inter_session" })).toBe("local_agent");
    expect(resolveA2aLocalActor({ kind: "internal_system" })).toBe("local_agent");
    expect(resolveA2aLocalActor({ kind: "remote_peer" })).toBe("local_agent");
    expect(resolveA2aLocalActor(undefined)).toBe("local_agent");
  });

  // THE ONE THAT BITES.
  it("lets an operator keep talking past the bound, and stops an agent at it", async () => {
    const contextKey = await openConversation();

    // Walk the whole bound as the operator. Every one of these is a fresh
    // chain, so the hop never climbs and none of them can be refused.
    for (let sent = 0; sent < TEAM_CHAT_MAX_CAUSAL_HOPS + 4; sent += 1) {
      const hop = await takeA2aOutboundHop({ contextKey, actor: "local_human" });
      expect(hop.ok, `human send ${sent + 1}`).toBe(true);
      if (hop.ok) {
        expect(hop.chain.hop).toBe(1);
      }
    }

    // The same conversation, now agents answering agents, climbs and stops.
    const refusedAt: number[] = [];
    for (let sent = 0; sent < TEAM_CHAT_MAX_CAUSAL_HOPS + 2; sent += 1) {
      const hop = await takeA2aOutboundHop({ contextKey, actor: "local_agent" });
      if (!hop.ok) {
        refusedAt.push(sent + 1);
      }
    }
    // It ran to the bound and then refused, rather than never refusing (the
    // bound is off) or refusing at once (the reset broke the count).
    expect(refusedAt[0]).toBeGreaterThan(1);
    expect(refusedAt.length).toBeGreaterThan(0);
  });

  it("gives a person's send a fresh chain rather than a bigger allowance", async () => {
    const contextKey = await openConversation();
    for (let sent = 0; sent < 5; sent += 1) {
      await takeA2aOutboundHop({ contextKey, actor: "local_agent" });
    }
    const climbed = getA2aContext(contextKey)?.chain;
    expect(climbed?.hop).toBe(5);

    const afterHuman = await takeA2aOutboundHop({ contextKey, actor: "local_human" });
    expect(afterHuman.ok).toBe(true);
    if (afterHuman.ok) {
      // A NEW chain id, not the old one carried on at hop 1: the exchange this
      // person started is a different exchange.
      expect(afterHuman.chain.hop).toBe(1);
      expect(afterHuman.chain.id).not.toBe(climbed?.id);
    }
  });

  it("breaks the chain of every conversation a chat carries when a person types", async () => {
    const first = await openConversation("ctx-1");
    const second = await openConversation("ctx-2");
    await takeA2aOutboundHop({ contextKey: first, actor: "local_agent" });
    await takeA2aOutboundHop({ contextKey: first, actor: "local_agent" });
    await takeA2aOutboundHop({ contextKey: second, actor: "local_agent" });

    const reset = await resetA2aChainsForLocalTurn({
      sessionKey: SESSION_KEY,
      provenance: { kind: "external_user" },
    });

    expect(reset).toBe(2);
    expect(getA2aContext(first)?.chain).toBeUndefined();
    expect(getA2aContext(second)?.chain).toBeUndefined();
  });

  it("leaves the chain alone when the turn is not a person's", async () => {
    const contextKey = await openConversation();
    await takeA2aOutboundHop({ contextKey, actor: "local_agent" });
    await takeA2aOutboundHop({ contextKey, actor: "local_agent" });

    for (const provenance of [{ kind: "inter_session" } as const, { kind: "remote_peer" } as const, undefined]) {
      const reset = await resetA2aChainsForLocalTurn({ sessionKey: SESSION_KEY, provenance });
      expect(reset).toBe(0);
    }
    // Still at two: an agent-to-agent exchange does not get its budget back.
    expect(getA2aContext(contextKey)?.chain?.hop).toBe(2);
  });

  it("costs an ordinary chat one lookup and touches nothing", async () => {
    const reset = await resetA2aChainsForLocalTurn({
      sessionKey: "agent:main:main",
      provenance: { kind: "external_user" },
    });
    expect(reset).toBe(0);
  });
});
