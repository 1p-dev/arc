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

import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The one fact that says a hosted chat still crosses by its agent's reply,
// doubled at its owner so a case can ask for a jailed agent's chat.
const facts = vi.hoisted(() => ({ jailed: false }));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  isAgentJailed: () => facts.jailed,
}));

// The host's detached watcher, doubled at its owner. The real one stays on a
// chat for up to a day and then makes an HTTP call; what it does is
// `late-reply-watch.test.ts`. What is asked here is whether the arm STARTS it,
// for which conversation and for which cause.
const lateWatch = vi.hoisted(() => ({ started: [] as Array<{ contextKey: string; cause: unknown }> }));
vi.mock("../../a2a/transport/late-reply-watch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/transport/late-reply-watch.js")>()),
  watchForA2aLateReply: (conversation: { contextKey: string }, _deps: unknown, cause: unknown) => {
    lateWatch.started.push({ contextKey: conversation.contextKey, cause });
    return null;
  },
}));

import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { a2aHostedSessionKey } from "../../a2a/conversation/admission.js";
import { a2aContextKey } from "../../a2a/conversation/correlation.js";
import { a2aConversationRef } from "../../a2a/conversation/hosted-session-key.js";
import { recordA2aConversationParticipant } from "../../a2a/conversation/participants.js";
import { readA2aPeerSendText } from "../../a2a/conversation/peer-send.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../a2a/conversation/return-route.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../../a2a/open/types.js";
import { ensureSelfA2aPeer } from "../../a2a/service.js";
import { markA2aContextDeleted, openA2aContext, recordA2aContextReplyPokeUrl } from "../../a2a/store/contexts.js";
import { createA2aGrant } from "../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import { recordA2aTaskState, touchA2aTask } from "../../a2a/store/tasks.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { createContact, mergeContacts } from "../../flowdown/runtime/contacts.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { closeOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { buildTeamChatTranscriptMessage } from "../../sessions/team-chat.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { createRemoteSendTool } from "../tools/remote-send-tool.js";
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

/** Their request has ended: the one task this conversation has is `completed`. */
async function endTheirRequest(): Promise<void> {
  await openTask();
  await recordA2aTaskState({ contextKey, grantId, peerTaskId: PEER_TASK, state: "completed" });
}

/** Their instance offered an address to be told at, as every send of theirs does when it has one. */
async function keepTheirAddress(): Promise<void> {
  await recordA2aContextReplyPokeUrl({ contextKey, url: "https://importer.example/webhooks/abcdefghijklmnopqrstuv" });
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
  invalidateAgentLocalResourcePrincipalCache();
});

afterEach(() => {
  facts.jailed = false;
  lateWatch.started = [];
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

describe("a send to the other side of a shared chat", () => {
  it("is recorded as an outgoing team-chat message in the hosted chat, and calls nobody", async () => {
    await openTask();

    const answer = send({ replyTo: ["r-1", "r-1", " "] });

    expect(answer.kind, JSON.stringify(answer)).toBe("answered");
    if (answer.kind !== "answered") {
      return;
    }
    expect(answer.payload).toMatchObject({ status: "accepted", remote: true, to: { name: "the other side" } });
    expect(answer.payload).not.toHaveProperty("sessionKey");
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

  it("stamps the turn origin on the row's provenance for owner and remote turns and omits it when unknown", async () => {
    await openTask();

    const ownerAnswer = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "owner reply" },
      context: {
        requesterSessionKey: hostedChat,
        hostedOwnerTurn: true,
        outsideTurn: true,
        senderOrigin: { origin: "operator", passedOn: false, sessionRefused: true },
      },
    });
    expect(ownerAnswer.kind === "answered" ? ownerAnswer.teamChatMessages[0]?.provenance?.origin : null).toBe(
      "operator",
    );

    const remoteAnswer = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "peer reply" },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: { origin: "remote", passedOn: false },
      },
    });
    expect(remoteAnswer.kind === "answered" ? remoteAnswer.teamChatMessages[0]?.provenance?.origin : null).toBe(
      "remote",
    );

    const unstampedAnswer = send({ message: "no turn origin" });
    expect(
      unstampedAnswer.kind === "answered" ? unstampedAnswer.teamChatMessages[0]?.provenance?.origin : "unexpected",
    ).toBeUndefined();

    const operatorWithoutHostedFlag = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "without hosted owner flag" },
      context: {
        requesterSessionKey: hostedChat,
        senderOrigin: { origin: "operator", passedOn: false },
      },
    });
    expect(
      operatorWithoutHostedFlag.kind === "answered"
        ? operatorWithoutHostedFlag.teamChatMessages[0]?.provenance?.origin
        : "unexpected",
    ).toBeUndefined();

    const scheduledOutsideJob = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "from scheduled job" },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: {
          origin: "remote",
          passedOn: true,
          scheduledJobs: ["job-out"],
          scheduledJobMakers: { "job-out": { makerSessionKey: hostedChat } },
        },
      },
    });
    expect(
      scheduledOutsideJob.kind === "answered" ? scheduledOutsideJob.teamChatMessages[0]?.provenance : null,
    ).toEqual({
      kind: "inter_session",
      sourceSessionKey: hostedChat,
      sourceTool: "teammate",
      origin: "remote",
      scheduledJobs: ["job-out"],
      scheduledJobMakers: { "job-out": { makerSessionKey: hostedChat } },
    });

    const scheduledOperatorWithoutHostedFlag = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "scheduled without hosted owner flag" },
      context: {
        requesterSessionKey: hostedChat,
        senderOrigin: {
          origin: "operator",
          passedOn: false,
          scheduledJobs: ["job-inside"],
          scheduledJobMakers: { "job-inside": { writtenBy: "operator" } },
        },
      },
    });
    expect(
      scheduledOperatorWithoutHostedFlag.kind === "answered"
        ? scheduledOperatorWithoutHostedFlag.teamChatMessages[0]?.provenance
        : null,
    ).toEqual({
      kind: "inter_session",
      sourceSessionKey: hostedChat,
      sourceTool: "teammate",
      scheduledJobs: ["job-inside"],
      scheduledJobMakers: { "job-inside": { writtenBy: "operator" } },
    });
  });

  it("warns in the send result when a named workspace file will not be sent along", async () => {
    await openTask();
    const expectedWarning =
      "The message was sent without its file: from this chat a file goes only when your operator asks for it here.";
    const link = "workspace://ws-1/out/report.pdf";

    const remoteWithFile = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: { origin: "remote", passedOn: false },
      },
    });
    expect(remoteWithFile.kind).toBe("answered");
    if (remoteWithFile.kind === "answered") {
      expect(remoteWithFile.payload.status).toBe("accepted");
      expect(remoteWithFile.payload.warning).toBe(expectedWarning);
    }

    const remoteMarkdownLink = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `See [the report](${link})` },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: { origin: "remote", passedOn: false },
      },
    });
    expect(remoteMarkdownLink.kind === "answered" ? remoteMarkdownLink.payload.warning : null).toBe(expectedWarning);

    const remoteWithoutFile = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: "No files here, or invalid workspace://ws-1/../escape.txt" },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: { origin: "remote", passedOn: false },
      },
    });
    expect(remoteWithoutFile.kind === "answered" ? remoteWithoutFile.payload.warning : "unexpected").toBeUndefined();

    const unstampedWithFile = send({ message: `Here it is: ${link}` });
    expect(unstampedWithFile.kind === "answered" ? unstampedWithFile.payload.warning : null).toBe(expectedWarning);

    const operatorWithoutHostedFlag = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
      context: {
        requesterSessionKey: hostedChat,
        senderOrigin: { origin: "operator", passedOn: false },
      },
    });
    expect(operatorWithoutHostedFlag.kind === "answered" ? operatorWithoutHostedFlag.payload.warning : null).toBe(
      expectedWarning,
    );

    const ownerWithFile = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
      context: {
        requesterSessionKey: hostedChat,
        hostedOwnerTurn: true,
        outsideTurn: true,
        senderOrigin: { origin: "operator", passedOn: false, sessionRefused: true },
      },
    });
    expect(ownerWithFile.kind === "answered" ? ownerWithFile.payload.warning : "unexpected").toBeUndefined();

    const scheduledOperatorWithFile = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
      context: {
        requesterSessionKey: hostedChat,
        hostedOwnerTurn: true,
        senderOrigin: {
          origin: "operator",
          passedOn: false,
          scheduledJobs: ["job-1"],
          scheduledJobMakers: { "job-1": { writtenBy: "operator" } },
        },
      },
    });
    expect(scheduledOperatorWithFile.kind === "answered" ? scheduledOperatorWithFile.payload.warning : null).toBe(
      expectedWarning,
    );

    // Through the full teammate tool surface, the model reads the warning in both text and details.
    const toolResult = await createTeammateTool({ agentSessionKey: hostedChat }).execute("send-file-warn", {
      action: "send",
      message: `Here it is: ${link}`,
    });
    const toolText = toolResult.content.map((block) => ("text" in block ? block.text : "")).join("\n");
    expect((toolResult.details as { warning?: unknown } | undefined)?.warning).toBe(expectedWarning);
    expect(toolText).toContain(expectedWarning);

    // A sandboxed agent's own jail is the bound, so its send carries no warning.
    env.writeAgentsConfig([{ id: ADVISOR, sandbox: { mode: "all" } }]);
    invalidateAgentLocalResourcePrincipalCache();
    const jailedWithFile = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
      context: {
        requesterSessionKey: hostedChat,
        outsideTurn: true,
        senderOrigin: { origin: "remote", passedOn: false },
      },
    });
    expect(jailedWithFile.kind === "answered" ? jailedWithFile.payload.warning : "unexpected").toBeUndefined();

    // Unreadable agent config fails closed and warns.
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH!;
    const savedConfig = fs.readFileSync(configPath, "utf8");
    try {
      fs.writeFileSync(configPath, "{ not valid json\n");
      invalidateAgentLocalResourcePrincipalCache();
      const unknownJailWithFile = answerHostedPeerSend({
        action: "send",
        args: { sessionKey: hostedChat, message: `Here it is: ${link}` },
        context: {
          requesterSessionKey: hostedChat,
          outsideTurn: true,
          senderOrigin: { origin: "remote", passedOn: false },
        },
      });
      expect(unknownJailWithFile.kind === "answered" ? unknownJailWithFile.payload.warning : null).toBe(
        expectedWarning,
      );
    } finally {
      fs.writeFileSync(configPath, savedConfig);
      invalidateAgentLocalResourcePrincipalCache();
    }
  });

  /**
   * WHO IT WENT TO, AT WRITE TIME. The card for this send names its addressee
   * from the row, so the row carries the other side's latest speaker as the
   * chat's own session entry keeps them: one point read, no transcript.
   */
  it("names the other side's latest speaker as the addressee, and nobody before they have spoken", async () => {
    await openTask();
    const loaded = loadSessionEntry(hostedChat);
    await upsertSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      entry: { sessionId: "hosted-session", updatedAt: 1 },
    });
    const before = send({});
    if (before.kind !== "answered") {
      throw new Error(JSON.stringify(before));
    }
    expect(before.teamChatMessages[0]?.teamChat).not.toHaveProperty("remoteRecipient");

    const rae = {
      kind: "agent" as const,
      displayName: "Rae",
      peerId: "peer-acme",
      avatarRef: "/__avatars__/shared/peer-abc?v=1",
    };
    await recordA2aConversationParticipant({ contextKey, localSessionKey: hostedChat }, rae);
    const after = send({});
    if (after.kind !== "answered") {
      throw new Error(JSON.stringify(after));
    }
    expect(after.teamChatMessages[0]?.teamChat.remoteRecipient).toEqual(rae);
    // It survives the normaliser every writer goes through, and it is not the
    // sender: the row's author is still this chat's own agent.
    const written = buildTeamChatTranscriptMessage(after.teamChatMessages[0]) as unknown as {
      teamChat?: Record<string, unknown>;
    };
    expect(written.teamChat?.remoteRecipient).toEqual(rae);
    expect(written.teamChat?.remoteAuthor).toBeUndefined();

    // Their operator speaks in the same conversation too: with no `to`, the
    // send is to the conversation, and no one of them is named as if chosen.
    await recordA2aConversationParticipant(
      { contextKey, localSessionKey: hostedChat },
      { kind: "human", displayName: "Dana", peerId: "peer-acme" },
    );
    const both = send({});
    if (both.kind !== "answered") {
      throw new Error(JSON.stringify(both));
    }
    expect(both.teamChatMessages[0]?.teamChat).not.toHaveProperty("remoteRecipient");
    expect(both.teamChatMessages[0]?.teamChat.toConversation).toBe(a2aConversationRef(contextKey));
    expect(both.recipient).toEqual({ name: "the other side" });
  });

  it("writes a row the conversation's reader knows, and a local send's row is not one", async () => {
    await openTask();
    const answer = send({});
    if (answer.kind !== "answered") {
      throw new Error(JSON.stringify(answer));
    }
    const conversation = { localSessionKey: hostedChat };
    const written = buildTeamChatTranscriptMessage(answer.teamChatMessages[0]);

    expect(readA2aPeerSendText(written, conversation)).toBe("the figures are ready");

    // A send to a LOCAL helper from inside the same hosted chat: outgoing, from
    // this chat, and addressed to somebody else. It must never cross.
    const toHelper = buildTeamChatTranscriptMessage({
      message: "look this up for me",
      teamChat: {
        ...answer.teamChatMessages[0].teamChat,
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

  it("answers in a jailed agent's CONNECTION chat too, which is the send remote_send makes", async () => {
    await openTask();
    facts.jailed = true;

    expect(send({}).kind).toBe("answered");
  });

  it("is every other call in a jailed agent's chat on a PUBLIC LINK, where nothing reads a send", async () => {
    // The same agent, a conversation a visitor opened on its public link.
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: ADVISOR });
    const openGrant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
      publicationId: publication.publicationId,
      state: "active",
    });
    const visitorContext = a2aContextKey(openGrant.grantId, "ctx-visitor");
    const visitorChat = a2aHostedSessionKey({ localAgentId: ADVISOR, contextKey: visitorContext });
    await openA2aContext({
      grantId: openGrant.grantId,
      role: "server",
      peerContextId: "ctx-visitor",
      localSessionKey: visitorChat,
      localAgentId: ADVISOR,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    await touchA2aTask({ contextKey: visitorContext, grantId: openGrant.grantId, peerTaskId: PEER_TASK });
    facts.jailed = true;

    // Recorded there, a send would be accepted and never carried.
    expect(send({ sessionKey: visitorChat }, visitorChat)).toEqual({ kind: "local" });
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

  it("refuses an empty message", async () => {
    await openTask();

    expect(send({ message: "  " })).toEqual({ kind: "refused", error: "message is required." });
  });
});

/**
 * A send made AFTER the other side's request has ended, which is the ordinary
 * case and not an edge: an owner asking their agent to write to the other side
 * does so in a turn of their own.
 *
 * THE CASE THAT BITES is the refusal. With no address there is no way to tell
 * their instance anything is waiting, so an `accepted` there is a message
 * recorded and never collected, and nobody would ever know. Its inversion is
 * beside it: with an address the send is taken, the agent is told what is true
 * and no more, and the one watcher is started for it.
 */
describe("a send after their request has ended", () => {
  it("is refused in words when their instance gave no address, and never says accepted", async () => {
    // No task at all, then one that has finished.
    expect(send({})).toMatchObject({ kind: "refused", error: expect.stringContaining("gave no address") });

    await endTheirRequest();
    expect(send({})).toMatchObject({ kind: "refused", error: expect.stringContaining("gave no address") });
    // And nothing was started for a send that was not taken.
    expect(lateWatch.started).toEqual([]);
  });

  it("is taken when there is an address, says what is true and promises nothing, and starts the one watcher", async () => {
    await endTheirRequest();
    await keepTheirAddress();

    const answer = send({});

    expect(answer.kind, JSON.stringify(answer)).toBe("answered");
    if (answer.kind !== "answered") {
      return;
    }
    expect(answer.payload).toMatchObject({ status: "accepted", remote: true, to: { name: "the other side" } });
    expect(answer.payload).not.toHaveProperty("sessionKey");
    // The same row an ordinary send records: what carries it is not this arm's.
    expect(answer.teamChatMessages).toHaveLength(1);
    // WHAT IS TRUE. Whether it reaches them is decided on THEIR instance, by a
    // window this one cannot see, so the answer names the condition.
    const told = String(answer.payload.delivery);
    expect(told).toContain("if they are still expecting a reply");
    expect(told).toContain("not at all if they stopped");
    // For THIS conversation, and as a late send: the watcher's other cause asks
    // for an unfinished task, finds none here, and would start nothing.
    expect(lateWatch.started).toEqual([{ contextKey, cause: "late_send" }]);
  });

  it("is taken for a conversation with no task at all, once there is an address", async () => {
    await keepTheirAddress();

    expect(send({}).kind).toBe("answered");
    expect(lateWatch.started).toHaveLength(1);
  });

  it("starts nothing while a request of theirs is open, because its stream carries the send", async () => {
    // A poke after every ordinary exchange would arm the other instance's
    // thirty second brake against the late send that really needs it.
    await openTask();
    await keepTheirAddress();

    const answer = send({});

    expect(answer.kind).toBe("answered");
    expect(answer.kind === "answered" ? answer.payload.delivery : "absent").toBeUndefined();
    expect(lateWatch.started).toEqual([]);
  });

  it("asks the watcher once per send and leaves once per turn to it", async () => {
    // The arm holds no state. One watcher per conversation is the watcher's
    // own rule (`late-reply-watch.test.ts`), so two sends in a turn are two
    // asks here and one poke there.
    await endTheirRequest();
    await keepTheirAddress();

    send({ message: "the figures moved" });
    send({ message: "and the meeting is on Tuesday" });

    expect(lateWatch.started).toHaveLength(2);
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

/**
 * A TEAM ROOM: two conversations, from two installations, in one hosted chat
 * (`a2a_contexts` allows many rows per `local_session_key`; the invite that
 * puts a second one there is another lane's). The agent names whom each send
 * is for by the contact handle in their tag.
 *
 * THE CASE THAT BITES is a send reaching the wrong party: everything after the
 * choice (the open request, the poke, the row's conversation) must be the
 * chosen conversation's and never the chat's first.
 */
describe("a chat with several other sides", () => {
  const OTHER_KEYS = createA2aTestKeys();
  let otherGrantId: string;
  let otherContextKey: string;
  let rae: { handle: string };
  let betsy: { handle: string };

  async function joinSecondParty(): Promise<void> {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const peer = await upsertA2aPeer({ publicKey: OTHER_KEYS.publicKey, label: "beta" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: ADVISOR });
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    otherGrantId = grant.grantId;
    otherContextKey = a2aContextKey(otherGrantId, "ctx-beta");
    // The SAME chat: this is what makes it a team room.
    await openA2aContext({
      grantId: otherGrantId,
      role: "server",
      peerContextId: "ctx-beta",
      localSessionKey: hostedChat,
      localAgentId: ADVISOR,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
  }

  /** Each party as the ingress files them: a contact, and the chat's participant row for their conversation. */
  async function fileParties(): Promise<void> {
    const loaded = loadSessionEntry(hostedChat);
    await upsertSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      entry: { sessionId: "hosted-session", updatedAt: 1 },
    });
    const raeContact = createContact({ displayName: "Rae (of acme)", kind: "external", isAgent: true });
    const betsyContact = createContact({ displayName: "Betsy (of beta)", kind: "external", isAgent: false });
    rae = { handle: raeContact.handle };
    betsy = { handle: betsyContact.handle };
    await recordA2aConversationParticipant(
      { contextKey, localSessionKey: hostedChat },
      { kind: "agent", displayName: "Rae", peerId: "peer-acme" },
      { contactId: raeContact.id, channelId: "channel-rae", isAgent: true },
    );
    await recordA2aConversationParticipant(
      { contextKey: otherContextKey, localSessionKey: hostedChat },
      { kind: "human", displayName: "Betsy", peerId: "peer-beta" },
      { contactId: betsyContact.id, channelId: "channel-betsy", isAgent: false },
    );
  }

  beforeEach(async () => {
    await joinSecondParty();
    await fileParties();
    // Both of their requests are open.
    await openTask();
    await touchA2aTask({ contextKey: otherContextKey, grantId: otherGrantId, peerTaskId: "task-beta" });
  });

  afterEach(() => {
    closeOrchestrationDb();
  });

  it("sends to the party `to` names, through that conversation alone", async () => {
    for (const [party, key, name] of [
      [rae, contextKey, "Rae"],
      [betsy, otherContextKey, "Betsy"],
    ] as const) {
      const answer = send({ to: party.handle });
      if (answer.kind !== "answered") {
        throw new Error(JSON.stringify(answer));
      }
      const record = answer.teamChatMessages[0]?.teamChat;
      expect(record?.toConversation, name).toBe(a2aConversationRef(key));
      expect(record?.remoteRecipient?.displayName, name).toBe(name);
      expect(answer.recipient.handle).toBe(party.handle);
    }
  });

  it("reaches either voice of one conversation by its handle, through that conversation, named as themselves", async () => {
    // Rae's operator speaks in Rae's conversation after her, with a contact of her own.
    const danaContact = createContact({ displayName: "Dana (of acme)", kind: "external", isAgent: false });
    await recordA2aConversationParticipant(
      { contextKey, localSessionKey: hostedChat },
      { kind: "human", displayName: "Dana", peerId: "peer-acme" },
      { contactId: danaContact.id, channelId: "channel-dana", isAgent: false },
    );

    for (const [handle, name, key] of [
      [rae.handle, "Rae", contextKey],
      [danaContact.handle, "Dana", contextKey],
      [betsy.handle, "Betsy", otherContextKey],
    ] as const) {
      const answer = send({ to: handle });
      if (answer.kind !== "answered") {
        throw new Error(JSON.stringify(answer));
      }
      const record = answer.teamChatMessages[0]?.teamChat;
      expect(record?.toConversation, name).toBe(a2aConversationRef(key));
      expect(record?.remoteRecipient?.displayName, name).toBe(name);
      expect(answer.recipient.handle, name).toBe(handle);
    }
    // Every voice is offered when nobody is named.
    const refused = send({});
    expect(refused.kind === "refused" ? refused.error : "").toContain(`${danaContact.handle} "Dana (of acme)"`);
  });

  it("pokes only the addressed conversation once their requests have ended", async () => {
    await recordA2aTaskState({ contextKey, grantId, peerTaskId: PEER_TASK, state: "completed" });
    await recordA2aTaskState({
      contextKey: otherContextKey,
      grantId: otherGrantId,
      peerTaskId: "task-beta",
      state: "completed",
    });
    await keepTheirAddress();
    await recordA2aContextReplyPokeUrl({
      contextKey: otherContextKey,
      url: "https://beta.example/webhooks/abcdefghijklmnopqrstuv",
    });

    expect(send({ to: betsy.handle }).kind).toBe("answered");

    expect(lateWatch.started).toEqual([{ contextKey: otherContextKey, cause: "late_send" }]);
  });

  it("judges whether their request is open by the addressed conversation, not the first", async () => {
    // Rae's request is open; Betsy's has ended and her instance gave no address.
    await recordA2aTaskState({
      contextKey: otherContextKey,
      grantId: otherGrantId,
      peerTaskId: "task-beta",
      state: "completed",
    });

    expect(send({ to: rae.handle }).kind).toBe("answered");
    expect(send({ to: betsy.handle })).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("gave no address"),
    });
  });

  it("reaches a party by the contact they were merged into, and by their own old handle, with no chat rewritten", async () => {
    // Betsy's conversation row still holds her own contact id; the operator
    // merges her into the contact they keep for her.
    const kept = createContact({ displayName: "Betsy Example", kind: "customer" });
    const merged = await mergeContacts({ from: betsy.handle, into: kept.id, by: "operator" });
    expect(merged.ok).toBe(true);
    for (const to of [kept.handle, betsy.handle]) {
      const answer = send({ to });
      if (answer.kind !== "answered") {
        throw new Error(JSON.stringify(answer));
      }
      expect(answer.teamChatMessages[0]?.teamChat?.toConversation, to).toBe(a2aConversationRef(otherContextKey));
      // Named as the contact is now: the kept one's handle and name.
      expect(answer.recipient.handle, to).toBe(kept.handle);
    }
  });

  it("refuses a send with no `to`, listing whom it could be for", () => {
    const answer = send({});

    expect(answer.kind).toBe("refused");
    const error = answer.kind === "refused" ? answer.error : "";
    expect(error).toContain("name who with to");
    expect(error).toContain(`${rae.handle} "Rae (of acme)"`);
    expect(error).toContain(`${betsy.handle} "Betsy (of beta)"`);
    expect(lateWatch.started).toEqual([]);
  });

  it("refuses a `to` naming nobody in this chat the same way", () => {
    const stranger = createContact({ displayName: "Somebody else", kind: "external" });

    for (const to of ["c-zzzz", stranger.handle]) {
      const answer = send({ to });
      expect(answer, to).toMatchObject({
        kind: "refused",
        error: expect.stringContaining(`Nobody in this chat is "${to}"`),
      });
      expect(answer.kind === "refused" ? answer.error : "").toContain(rae.handle);
    }
  });

  it("refuses `to` beside an address on this instance", () => {
    expect(send({ to: rae.handle, sessionKey: `agent:${ADVISOR}:main` })).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("to names somebody on the other side"),
    });
    expect(send({ to: rae.handle, sessionKey: undefined, agentId: "helper" })).toMatchObject({ kind: "refused" });
  });

  it("goes the same way through the teammate tool, with no sessionKey at all", async () => {
    const tool = createTeammateTool({ agentSessionKey: hostedChat });

    const result = await tool.execute("send-to", { action: "send", to: betsy.handle, message: "the figures" });

    const details = (result.details ?? {}) as { status?: unknown; error?: unknown; teamChatMessages?: unknown[] };
    expect(details.error, JSON.stringify(details)).toBeUndefined();
    expect(details.status).toBe("accepted");
    const [row] = details.teamChatMessages as Array<{ teamChat: { toConversation?: string } }>;
    expect(row?.teamChat.toConversation).toBe(a2aConversationRef(otherContextKey));
  });

  it("tells the model whom by handle and name, and no internal id, through both tools", async () => {
    const teammate = await createTeammateTool({ agentSessionKey: hostedChat }).execute("send-ids", {
      action: "send",
      to: rae.handle,
      message: "the figures",
    });
    facts.jailed = true;
    const remote = await createRemoteSendTool({ sessionKey: hostedChat }).execute("send-ids", {
      message: "the figures",
      to: betsy.handle,
    } as never);

    for (const [result, party, name] of [
      [teammate, rae, "Rae (of acme)"],
      [remote, betsy, "Betsy (of beta)"],
    ] as const) {
      // What the model reads: the result's text, and its details without the
      // descriptor the transcript guard takes off before the model sees it.
      const { teamChatMessages: _descriptor, ...shown } = (result.details ?? {}) as Record<string, unknown>;
      const text = result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
      expect(shown, name).toMatchObject({ status: "accepted", to: { handle: party.handle, name } });
      for (const internal of [hostedChat, contextKey, otherContextKey, grantId, otherGrantId, "ctx-", "peer-"]) {
        expect(text, `${name}: ${internal}`).not.toContain(internal);
        expect(JSON.stringify(shown), `${name}: ${internal}`).not.toContain(internal);
      }
    }
  });

  it("goes the same way through remote_send", async () => {
    facts.jailed = true;
    const tool = createRemoteSendTool({ sessionKey: hostedChat });

    const result = await tool.execute("send-to", { message: "the figures", to: rae.handle } as never);

    const details = (result.details ?? {}) as { status?: unknown; teamChatMessages?: unknown[] };
    expect(details.status, JSON.stringify(details)).toBe("accepted");
    const [row] = details.teamChatMessages as Array<{ teamChat: { toConversation?: string } }>;
    expect(row?.teamChat.toConversation).toBe(a2aConversationRef(contextKey));
  });
});

describe("a chat with one other side", () => {
  it("sends with no `to` and no sessionKey, as today", async () => {
    await openTask();
    const tool = createTeammateTool({ agentSessionKey: hostedChat });

    const result = await tool.execute("send-bare", { action: "send", message: "the figures are ready" });

    const details = (result.details ?? {}) as { status?: unknown; error?: unknown; teamChatMessages?: unknown[] };
    expect(details.error, JSON.stringify(details)).toBeUndefined();
    expect(details.status).toBe("accepted");
    const [row] = details.teamChatMessages as Array<{ teamChat: { toConversation?: string } }>;
    expect(row?.teamChat.toConversation).toBe(a2aConversationRef(contextKey));
  });

  it("refuses `to` in a chat nobody outside started, and leaves an ordinary send alone", async () => {
    const ordinary = `agent:${ADVISOR}:main`;
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { to: "c-7kq2", message: "hello" },
        context: { requesterSessionKey: ordinary },
      }),
    ).toMatchObject({ kind: "refused", error: expect.stringContaining("this chat is not one") });
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { sessionKey: "agent:helper:main", message: "hello" },
        context: { requesterSessionKey: ordinary },
      }),
    ).toEqual({ kind: "local" });
  });
});
