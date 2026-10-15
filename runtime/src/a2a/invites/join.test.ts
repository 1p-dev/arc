/**
 * Joining a hosted chat from the side that holds a grant, over the real store
 * and a transport that records what it was handed.
 *
 * THE CASE THAT BITES is `sends nothing for a link naming anywhere else`. A
 * join link is pasted by a person or handed to an agent, and the one thing it
 * must never do is make this installation send a token, or anything, to an
 * address it chose: the link only SELECTS one of our own imports.
 *
 * And a refused join leaves this installation as it found it: no chat, no
 * conversation row.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_OPERATOR_REFUSAL_REASONS } from "../contract.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import type { A2aPairingCaller } from "../pairing/authz.js";
import { a2aProtocolUrl } from "../pairing/peer-client.js";
import { ensureSelfA2aPeer } from "../service.js";
import { findA2aContext, listA2aContextsForSession, openA2aContext } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { setA2aTransport, type A2aOutboundMessage, type A2aSendResult, type A2aTransport } from "../transport/types.js";
import { readPlayerOneWireEnvelope, writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { A2A_CHAT_JOIN_HOST_REFUSALS, A2A_CHAT_JOIN_LOCAL_REFUSALS } from "./join-refusals.js";
import { joinA2aChat, type A2aChatJoinFrom } from "./join.js";
import { a2aChatJoinUrl } from "./link.js";

const HOST_ORIGIN = "https://host.example";
const HOST_AGENT = "advisor";
const IMPORTED = "acme-advisor";
const TOKEN = "t".repeat(43);
const LINK = a2aChatJoinUrl({ origin: HOST_ORIGIN, hostAgentId: HOST_AGENT, token: TOKEN });
const ACK: A2aSendResult = { status: "accepted", peerMessageId: "ack-1" };
const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: ["operator.pairing"] };

let env: A2aTestEnvironment;
let sent: A2aOutboundMessage[];
let grantId: string;

function transport(answer: A2aSendResult = ACK): A2aTransport {
  return {
    send: async (message) => {
      sent.push(message);
      return answer;
    },
    stream: async () => {
      throw new Error("a join is one request, never a stream");
    },
    resubscribe: async () => ({ status: "refused", reason: "peer_unreachable" }),
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => ({ status: "absent" as const }),
  };
}

async function join(options: { answer?: A2aSendResult; link?: string; from?: A2aChatJoinFrom } = {}) {
  setA2aTransport(transport(options.answer));
  return await joinA2aChat({
    link: options.link ?? LINK,
    caller: OPERATOR,
    from: options.from ?? { kind: "new_direct_chat" },
    provenance: { kind: "external_user", sourceChannel: "webchat" },
  });
}

function contextCount(): number {
  return Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM a2a_contexts").get() as { n: number }).n);
}

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-join-");
  sent = [];
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: HOST_AGENT,
    displayName: "Acme advisor",
    cardUrl: a2aProtocolUrl({ origin: HOST_ORIGIN, hostAgentId: HOST_AGENT }),
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  grantId = grant.grantId;
  await registerA2aImportedAgent({ localAgentId: IMPORTED, grantId });
  env.writeAgentsConfig([{ id: "wanda" }, { id: IMPORTED, runtime: { type: "a2a" } }]);
});

afterEach(() => {
  setA2aTransport(null);
  env.dispose();
});

describe("joining a chat another installation hosts", () => {
  it("sends one wordless message carrying the token in the envelope, then opens a new direct chat", async () => {
    const joined = await join();
    expect(joined).toMatchObject({ ok: true, importedAgentId: IMPORTED, agentName: "Acme advisor" });
    if (!joined.ok) {
      return;
    }
    expect(sent).toHaveLength(1);
    const message = sent[0];
    if (!message) {
      throw new Error("nothing was sent");
    }
    expect(message.text).toBe("");
    expect(message.join).toBe(TOKEN);
    expect(message.author.kind).toBe("human");
    expect(message.correlation).toMatchObject({ kind: "initiating_request", grantId });
    // The token is in the envelope and nowhere a person or a model reads.
    expect(message.text).not.toContain(TOKEN);
    expect(message.author.displayName).not.toContain(TOKEN);

    // A NEW direct chat with the imported agent, holding the conversation the
    // message opened.
    expect(joined.sessionKey).toMatch(new RegExp(`^agent:${IMPORTED}:aa:[0-9a-f-]{36}$`));
    expect(loadSessionEntry(joined.sessionKey).entry).toBeTruthy();
    const context = findA2aContext({ grantId, peerContextId: message.correlation.peerContextId });
    expect(context).toMatchObject({
      role: "client",
      state: "active",
      localSessionKey: joined.sessionKey,
      localAgentId: IMPORTED,
    });
  });

  // THE ONE THAT BITES.
  it("sends nothing for a link naming anywhere else, or another agent, and makes nothing", async () => {
    for (const link of [
      a2aChatJoinUrl({ origin: "https://evil.example", hostAgentId: HOST_AGENT, token: TOKEN }),
      a2aChatJoinUrl({ origin: HOST_ORIGIN, hostAgentId: "someone-else", token: TOKEN }),
      a2aChatJoinUrl({ origin: "http://host.example", hostAgentId: HOST_AGENT, token: TOKEN }),
    ]) {
      expect(await join({ link }), link).toMatchObject({ ok: false, reason: "join_no_grant" });
    }
    expect(await join({ link: "https://host.example/__a2a__/share/abc" })).toMatchObject({
      ok: false,
      reason: "bad_join_link",
    });
    expect(sent).toHaveLength(0);
    expect(contextCount()).toBe(0);
  });

  it("fails over a revoked grant without sending anything", async () => {
    await revokeA2aGrant(grantId);
    expect(await join()).toMatchObject({ ok: false, reason: "join_no_grant", detail: "grant_revoked" });
    expect(sent).toHaveLength(0);
    expect(contextCount()).toBe(0);
  });

  it("tells the person the host's reason, and makes nothing here", async () => {
    for (const reason of A2A_CHAT_JOIN_HOST_REFUSALS) {
      const answer: A2aSendResult = {
        status: "refused",
        reason: "peer_refused",
        detail: `UnsupportedOperationError: ${reason}`,
      };
      expect(await join({ answer }), reason).toMatchObject({ ok: false, reason });
    }
    expect(contextCount()).toBe(0);
  });

  it("is not a join when the host answers anything but an acknowledgement", async () => {
    // A host that does not know what a join is takes the message as a first
    // turn and answers a task; that placed nobody in the room.
    const task: A2aSendResult = { status: "accepted", peerTaskId: "task-1", taskState: "working" };
    expect(await join({ answer: task })).toMatchObject({ ok: false, reason: "join_unconfirmed" });
    expect(await join({ answer: { status: "uncertain", detail: "lost" } })).toMatchObject({
      ok: false,
      reason: "join_unconfirmed",
    });
    expect(
      await join({ answer: { status: "refused", reason: "peer_unreachable", detail: "ECONNREFUSED" } }),
    ).toMatchObject({ ok: false, reason: "join_unconfirmed" });
    expect(contextCount()).toBe(0);
  });

  it("joins from an agent's own chat, as that agent, and refuses a chat that already talks to it", async () => {
    const chat = "agent:wanda:main";
    const from: A2aChatJoinFrom = {
      kind: "local_agent",
      sessionKey: chat,
      localAgentId: "wanda",
      agentDisplayName: "Wanda",
    };
    setA2aTransport(transport());
    const joined = await joinA2aChat({
      link: LINK,
      caller: { kind: "agent", agentId: "wanda" },
      from,
      provenance: { kind: "inter_session", sourceSessionKey: chat, sourceTool: "a2a_connections" },
    });
    expect(joined).toMatchObject({ ok: true, sessionKey: chat });
    expect(sent[0]?.author).toMatchObject({ kind: "agent", displayName: "Wanda" });
    expect(listA2aContextsForSession(chat)).toEqual([
      expect.objectContaining({ role: "client", localAgentId: "wanda", grantId }),
    ]);

    expect(await join({ from })).toMatchObject({ ok: false, reason: "already_in_conversation" });
    expect(sent).toHaveLength(1);
  });

  it("refuses a person without the pairing scope before anything else", async () => {
    const answer = await joinA2aChat({
      link: LINK,
      caller: { kind: "human", role: "operator", scopes: ["operator.read"] },
      from: { kind: "new_direct_chat" },
    });
    expect(answer).toMatchObject({ ok: false, reason: "missing_scope" });
    expect(sent).toHaveLength(0);
  });

  it("does not count an existing conversation on another chat against a new direct chat", async () => {
    await openA2aContext({
      grantId,
      role: "client",
      peerContextId: "older",
      localSessionKey: `agent:${IMPORTED}:aa:older`,
      localAgentId: IMPORTED,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect((await join()).ok).toBe(true);
  });
});

describe("the join vocabulary", () => {
  it("names every reason a person can meet in the operator refusals, so the page has a sentence for it", () => {
    const operatorReasons = new Set<string>(A2A_OPERATOR_REFUSAL_REASONS);
    for (const reason of [...A2A_CHAT_JOIN_HOST_REFUSALS, ...A2A_CHAT_JOIN_LOCAL_REFUSALS]) {
      // `already_in_conversation` is the agent tool's alone; the page never meets it.
      if (reason === "already_in_conversation") {
        continue;
      }
      expect(operatorReasons.has(reason), reason).toBe(true);
    }
  });

  it("carries the token as a member of the envelope, and drops one that is not a token", () => {
    const author = { kind: "human" as const, displayName: "Dana" };
    const read = readPlayerOneWireEnvelope(writePlayerOneWireEnvelope({ author, join: TOKEN }));
    expect(read.ok && read.envelope.join).toBe(TOKEN);
    const plain = readPlayerOneWireEnvelope(writePlayerOneWireEnvelope({ author }));
    expect(plain.ok && "join" in plain.envelope).toBe(false);
    for (const bad of ["", "has space", "x".repeat(257), 42]) {
      const bag = { "player-one.a2a": { v: 1, author, join: bad } };
      const forged = readPlayerOneWireEnvelope(bag);
      // The author still reads: a bad token is no join, never an unreadable message.
      expect(forged.ok, String(bad)).toBe(true);
      expect(forged.ok && forged.envelope.join, String(bad)).toBeUndefined();
    }
  });
});
