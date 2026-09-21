/**
 * A teammate send to the other side of a chat another instance started.
 *
 * THE CASE THAT BITES is `answers only the caller's own hosted chat`. The route
 * is a session key the model is handed, and a model can hand it back from
 * anywhere. What keeps it from naming anything new is that the arm compares it
 * with the CALLER's key from the tool context and asks the store about that
 * chat; drop either half and a route pasted into another chat, or an ordinary
 * chat's own key, starts leaving the instance.
 *
 * ITS INVERSION IS BESIDE IT: in a chat nobody else started, the same call must
 * reach none of this and keep the refusal it has always had.
 *
 * The store is real. Nothing is sent anywhere, because the arm calls nobody:
 * what it decides is whether a send is RECORDED, and as what.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The one fact that says a hosted chat still crosses by its agent's reply,
// doubled at its owner so a case can ask for a jailed agent's chat.
const facts = vi.hoisted(() => ({ jailed: false }));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  isAgentJailed: () => facts.jailed,
}));

import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { a2aHostedSessionKey } from "../../a2a/conversation/admission.js";
import { a2aContextKey } from "../../a2a/conversation/correlation.js";
import { readA2aPeerSendText } from "../../a2a/conversation/peer-send.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../a2a/conversation/return-route.js";
import { ensureSelfA2aPeer } from "../../a2a/service.js";
import { markA2aContextDeleted, openA2aContext } from "../../a2a/store/contexts.js";
import { createA2aGrant } from "../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import { recordA2aTaskState, touchA2aTask } from "../../a2a/store/tasks.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { buildTeamChatTranscriptMessage, type TeamChatMessageDescriptor } from "../../sessions/team-chat.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { answerHostedPeerSend } from "./hosted-peer-send.js";

const REMOTE_KEYS = createA2aTestKeys();
const ADVISOR = "advisor";
const PEER_CONTEXT = "ctx-shared";
const PEER_TASK = "task-1";

let env: A2aTestEnvironment;
let grantId: string;
let contextKey: string;
let hostedChat: string;

async function openTask(): Promise<void> {
  await touchA2aTask({ contextKey, grantId, peerTaskId: PEER_TASK });
}

function send(args: Record<string, unknown>, requesterSessionKey = hostedChat) {
  return answerHostedPeerSend({
    action: "send",
    args: { sessionKey: hostedChat, message: "the figures are ready", ...args },
    context: { requesterSessionKey },
  });
}

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-hosted-peer-send-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE_KEYS.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: ADVISOR });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  grantId = grant.grantId;
  contextKey = a2aContextKey(grantId, PEER_CONTEXT);
  hostedChat = a2aHostedSessionKey({ localAgentId: ADVISOR, contextKey });
  await openA2aContext({
    grantId,
    role: "server",
    peerContextId: PEER_CONTEXT,
    localSessionKey: hostedChat,
    localAgentId: ADVISOR,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  env.writeAgentsConfig([{ id: ADVISOR }]);
});

afterEach(() => {
  facts.jailed = false;
  env.dispose();
});

describe("a send to the other side of a shared chat", () => {
  it("is recorded as an outgoing team-chat message in the hosted chat, and calls nobody", async () => {
    await openTask();

    const answer = send({ replyTo: ["r-1", "r-1", " "] });

    expect(answer.kind, JSON.stringify(answer)).toBe("answered");
    if (answer.kind !== "answered") {
      return;
    }
    expect(answer.payload).toMatchObject({ status: "accepted", sessionKey: hostedChat, remote: true });
    expect(answer.teamChatMessages).toHaveLength(1);
    const [descriptor] = answer.teamChatMessages;
    expect(descriptor?.message).toBe("the figures are ready");
    expect(descriptor?.teamChat).toMatchObject({
      direction: "outgoing",
      fromAgentId: ADVISOR,
      fromSessionKey: hostedChat,
      toSessionKey: hostedChat,
      replyId: answer.payload.replyId,
      replyTo: ["r-1"],
    });
    // Nothing about the connection or the peer is in what the page and the
    // model are shown of the record.
    expect(JSON.stringify(descriptor?.teamChat)).not.toContain(grantId);
    expect(JSON.stringify(descriptor?.teamChat)).not.toContain(PEER_CONTEXT);
  });

  it("writes a row the conversation's reader knows, and a local send's row is not one", async () => {
    await openTask();
    const answer = send({});
    if (answer.kind !== "answered") {
      throw new Error(JSON.stringify(answer));
    }
    const conversation = { localSessionKey: hostedChat };
    const written = buildTeamChatTranscriptMessage(answer.teamChatMessages[0] as TeamChatMessageDescriptor);

    expect(readA2aPeerSendText(written, conversation)).toBe("the figures are ready");

    // A send to a LOCAL helper from inside the same hosted chat: outgoing, from
    // this chat, and addressed to somebody else. It must never cross.
    const toHelper = buildTeamChatTranscriptMessage({
      message: "look this up for me",
      teamChat: {
        ...(answer.teamChatMessages[0] as TeamChatMessageDescriptor).teamChat,
        toAgentId: "helper",
        toSessionKey: "agent:helper:subagent:1",
      },
    });
    expect(readA2aPeerSendText(toHelper, conversation)).toBeNull();
    // The other side's own message, the agent's prose, and another chat's send.
    expect(readA2aPeerSendText({ role: "user", content: "hello" }, conversation)).toBeNull();
    expect(
      readA2aPeerSendText({ role: "assistant", content: [{ type: "text", text: "a private thought" }] }, conversation),
    ).toBeNull();
    expect(readA2aPeerSendText(written, { localSessionKey: "agent:advisor:a2a:0000000000000000" })).toBeNull();
  });

  it("answers only the caller's own hosted chat", async () => {
    await openTask();

    // The same route handed back from another chat of the same agent.
    expect(send({}, `agent:${ADVISOR}:main`)).toEqual({ kind: "local" });
    // An ordinary chat naming itself: the local path's refusal stands.
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { sessionKey: `agent:${ADVISOR}:main`, message: "hello" },
        context: { requesterSessionKey: `agent:${ADVISOR}:main` },
      }),
    ).toEqual({ kind: "local" });
    // Any other action on the route.
    expect(
      answerHostedPeerSend({
        action: "start",
        args: { sessionKey: hostedChat, message: "hello" },
        context: { requesterSessionKey: hostedChat },
      }),
    ).toEqual({ kind: "local" });
  });

  it("is every other call in a jailed agent's chat, where nothing reads a send", async () => {
    await openTask();
    facts.jailed = true;

    // Recorded there, a send would be accepted and never carried.
    expect(send({})).toEqual({ kind: "local" });
  });

  it("is local again once the conversation has ended", async () => {
    await openTask();
    await markA2aContextDeleted(contextKey);

    expect(send({})).toEqual({ kind: "local" });
  });

  it("refuses a second address beside the route rather than choosing one", async () => {
    await openTask();

    for (const other of ["agentId", "label", "threadId"]) {
      const answer = send({ [other]: "helper" });
      expect(answer, other).toMatchObject({ kind: "refused", error: expect.stringContaining(other) });
    }
  });

  it("refuses in words when the other side has nothing open, and never says accepted", async () => {
    // No task at all, then one that has finished.
    expect(send({})).toMatchObject({ kind: "refused", error: expect.stringContaining("no request open") });

    await openTask();
    await recordA2aTaskState({ contextKey, grantId, peerTaskId: PEER_TASK, state: "completed" });
    expect(send({})).toMatchObject({ kind: "refused", error: expect.stringContaining("no request open") });
  });

  it("refuses an empty message", async () => {
    await openTask();

    expect(send({ message: "  " })).toEqual({ kind: "refused", error: "message is required." });
  });
});

describe("through the teammate tool", () => {
  it("passes the tool's own argument rules and returns the descriptor the transcript guard persists", async () => {
    await openTask();
    const tool = createTeammateTool({ agentSessionKey: hostedChat });

    const result = await tool.execute("send-route", {
      action: "send",
      sessionKey: hostedChat,
      message: "the figures are ready",
    });

    const details = (result.details ?? {}) as { status?: unknown; error?: unknown; teamChatMessages?: unknown[] };
    expect(details.error, JSON.stringify(details)).toBeUndefined();
    expect(details.status).toBe("accepted");
    expect(details.teamChatMessages).toHaveLength(1);
  });

  it("keeps the calling-session refusal in a chat nobody else started", async () => {
    const ordinary = `agent:${ADVISOR}:main`;
    const tool = createTeammateTool({ agentSessionKey: ordinary });

    const result = await tool.execute("send-self", { action: "send", sessionKey: ordinary, message: "hello" });

    const details = (result.details ?? {}) as { status?: unknown; teamChatMessages?: unknown };
    expect(details.status).not.toBe("accepted");
    expect(details.teamChatMessages).toBeUndefined();
  });
});
