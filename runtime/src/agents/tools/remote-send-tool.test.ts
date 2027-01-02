import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `remote_send` is the `teammate` send to a hosted chat's own key, for an agent
 * that has no `teammate` and names nothing.
 *
 * What is pinned is that it IS that send: the same arm
 * (`team-chat/hosted-peer-send.ts`, its real body, observed through the lookups
 * it is handed), the same row, the same late-send poke and the same refusals. The store
 * is doubled at its edges because the question here is what the tool hands the
 * arm and what it gives back; the arm over the real store is pinned beside it
 * (`hosted-peer-send.test.ts`), and which chat is which over the real store in
 * `a2a/conversation/hosted-turn.test.ts`.
 */

const facts = vi.hoisted(() => ({
  jailed: true,
  granteePeerId: "peer-1",
  tasks: [] as Array<{ state: string }>,
  pokeUrl: "https://importer.example/poke/abc" as string | null,
  watch: vi.fn(),
  conversation: null as Record<string, unknown> | null,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: () => facts.jailed,
}));

vi.mock("../../a2a/store/contexts.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listA2aContextsForSession: (key: string) =>
    facts.conversation && key === facts.conversation.localSessionKey ? [facts.conversation] : [],
  readA2aContextReplyPokeUrl: () => facts.pokeUrl,
}));

vi.mock("../../a2a/store/grants.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getA2aGrant: (grantId: string) => ({ grantId, granteePeerId: facts.granteePeerId, publicationId: "pub-1" }),
}));

vi.mock("../../a2a/store/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listA2aTasksForContext: () => facts.tasks,
}));

// Whole: the detached watcher is only observed here, never run.
vi.mock("../../a2a/transport/late-reply-watch.js", () => ({ watchForA2aLateReply: facts.watch }));

import { buildA2aPeerSendRecord } from "../../a2a/conversation/peer-send.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../../a2a/open/types.js";
import { __testing as turnChainTesting, advanceTeamChatTurnChain } from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { answerHostedPeerSend } from "../team-chat/hosted-peer-send.js";
import { createRemoteSendTool, REMOTE_SEND_TOOL_NAME } from "./remote-send-tool.js";

const HOSTED = "agent:shopbot:a2a:0123456789abcdef";
const CONVERSATION = {
  contextKey: "grant-1:ctx-1",
  grantId: "grant-1",
  role: "server",
  state: "active",
  localSessionKey: HOSTED,
  localAgentId: "shopbot",
};

type Details = Record<string, unknown> & { teamChatMessages?: unknown[] };

async function send(sessionKey: string | undefined, message: unknown) {
  const tool = createRemoteSendTool({ sessionKey });
  const result = (await tool.execute("call-1", { message } as never)) as { details: Details };
  return result.details;
}

beforeEach(() => {
  facts.jailed = true;
  facts.granteePeerId = "peer-1";
  facts.tasks = [{ state: "working" }];
  facts.pokeUrl = "https://importer.example/poke/abc";
  facts.conversation = { ...CONVERSATION };
});

afterEach(() => {
  turnChainTesting.reset();
  vi.clearAllMocks();
});

describe("remote_send in a jailed agent's connection chat", () => {
  it("is the teammate send to the chat's own key: the same arm asks for the same conversation", async () => {
    const listConversations = vi.fn(() => [facts.conversation] as never);
    const listTasks = vi.fn(() => facts.tasks as never);
    const tool = createRemoteSendTool({ sessionKey: HOSTED }, { listConversations, listTasks });

    const result = (await tool.execute("call-1", { message: "Nine to five." } as never)) as { details: Details };

    expect(listConversations.mock.calls).toEqual([[HOSTED]]);
    expect(listTasks.mock.calls).toEqual([[CONVERSATION.contextKey]]);
    expect(result.details).toMatchObject({ status: "accepted", remote: true, to: { name: expect.any(String) } });
    // No key of this chat or of the conversation reaches the model.
    expect(result.details).not.toHaveProperty("sessionKey");
  });

  it("writes exactly the row a teammate send to that key writes", async () => {
    const details = await send(HOSTED, "Nine to five.");
    const replyId = details.replyId as string;
    expect(details.teamChatMessages).toEqual([
      {
        message: "Nine to five.",
        teamChat: buildA2aPeerSendRecord({ conversation: CONVERSATION, replyId }),
        provenance: { kind: "inter_session", sourceSessionKey: HOSTED, sourceTool: "teammate" },
      },
    ]);
    // The same call made the `teammate` way, id for id apart from the new reply id.
    const direct = answerHostedPeerSend({
      action: "send",
      args: { sessionKey: HOSTED, message: "Nine to five." },
      context: { requesterSessionKey: HOSTED },
    });
    expect(direct.kind).toBe("answered");
    if (direct.kind === "answered") {
      const theirs = JSON.parse(
        JSON.stringify(direct.teamChatMessages).replaceAll(String(direct.payload.replyId), replyId),
      );
      expect(details.teamChatMessages).toEqual(theirs);
    }
    expect(facts.watch, "a send while their request is open started the late watcher").not.toHaveBeenCalled();
  });

  it("starts the same late-send poke once their request has ended", async () => {
    facts.tasks = [{ state: "completed" }];

    const details = await send(HOSTED, "The part arrived.");

    expect(facts.watch).toHaveBeenCalledTimes(1);
    expect(facts.watch.mock.calls[0]?.[0]).toMatchObject({ contextKey: CONVERSATION.contextKey });
    expect(facts.watch.mock.calls[0]?.[2]).toBe("late_send");
    expect(details).toMatchObject({ status: "accepted", delivery: expect.stringContaining("Sent.") });
  });

  it("gives the arm's own refusal when nothing can reach them, and writes no row", async () => {
    facts.tasks = [{ state: "completed" }];
    facts.pokeUrl = null;

    const details = await send(HOSTED, "The part arrived.");

    expect(details).toMatchObject({ status: "error", error: expect.stringContaining("would not reach them") });
    expect(details.teamChatMessages).toBeUndefined();
    expect(facts.watch).not.toHaveBeenCalled();
  });

  it("refuses an empty message in the arm's words", async () => {
    expect(await send(HOSTED, "   ")).toMatchObject({ status: "error", error: "message is required." });
  });
});

describe("remote_send anywhere else", () => {
  it("refuses on a public link, where the reply is what crosses, and writes nothing", async () => {
    facts.granteePeerId = A2A_OPEN_GRANTEE_PEER_ID;

    const details = await send(HOSTED, "hello");

    expect(details).toMatchObject({ status: "error", error: expect.stringContaining("only works in a chat another") });
    expect(details.teamChatMessages).toBeUndefined();
    expect(facts.watch).not.toHaveBeenCalled();
  });

  it("refuses in the agent's own chat, and with no session at all", async () => {
    for (const key of ["agent:shopbot:main", undefined]) {
      const details = await send(key, "hello");
      expect(details, String(key)).toMatchObject({ status: "error" });
      expect(details.teamChatMessages).toBeUndefined();
    }
  });

  it("takes a message and, for a chat with several other sides, whom it is for: nothing else to address", () => {
    const tool = createRemoteSendTool({ sessionKey: HOSTED });
    expect(tool.name).toBe(REMOTE_SEND_TOOL_NAME);
    expect(REMOTE_SEND_TOOL_NAME).toBe("remote_send");
    expect(Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties)).toEqual([
      "message",
      "to",
    ]);
  });

  it("ignores an address smuggled into the call: the route is the run's own key", async () => {
    const listConversations = vi.fn(() => []);
    const tool = createRemoteSendTool({ sessionKey: "agent:shopbot:main" }, { listConversations });
    const result = (await tool.execute("call-2", { message: "hi", sessionKey: HOSTED, agentId: "main" } as never)) as {
      details: Details;
    };
    expect(result.details).toMatchObject({ status: "error" });
    expect(result.details.teamChatMessages).toBeUndefined();
    // Its own chat is not a shared one, so no conversation is even looked up.
    expect(listConversations).not.toHaveBeenCalled();
  });

  it("refuses sends to another Arc once the turn chain or a steered chain reaches the 500-hop limit", async () => {
    const directTool = createRemoteSendTool({
      sessionKey: HOSTED,
      teamChatChain: { id: "c-remote", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
    });
    const direct = (await directTool.execute("call-limit", { message: "Over limit" } as never)) as {
      details: Details;
    };
    expect(direct.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
    });

    // A busy turn whose starting chain was below 500 still refuses once a steer advances it to 500.
    advanceTeamChatTurnChain(HOSTED, { id: "c-steered", hop: TEAM_CHAT_MAX_CAUSAL_HOPS });
    const steeredTool = createRemoteSendTool({
      sessionKey: HOSTED,
      teamChatChain: { id: "c-steered", hop: 2 },
    });
    const steered = (await steeredTool.execute("call-steered-limit", { message: "Steered over limit" } as never)) as {
      details: Details;
    };
    expect(steered.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      chain: { id: "c-steered", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
      hopsRemaining: 0,
    });
  });
});
