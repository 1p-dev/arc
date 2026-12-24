import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_PRIVATE_AUTHOR_MODEL_MARKER } from "../../sessions/remote-author.js";
import { buildTeamChatOutgoingModelMarker, type TeamChatRecord } from "../../sessions/team-chat.js";
import { shareMemberProvenance } from "../../sharing/labels.js";
import {
  compactionSessionRef,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
} from "./compact.hooks.harness.js";

// A compaction summary is built from the same history an ordinary run reads,
// and it is the one reading whose output outlives the messages it read: after
// compaction, what the summariser believed about who said what is what the
// session believes for the rest of its life.
//
// `compact.ts` builds its own stream chain -- a separate session, a separate
// provider call -- and until this change it installed only the test-harness
// identity wrapper. The team-chat annotator, which is the only thing at the
// provider boundary that can tell a teammate's words from the operator's, was
// not in it. Every replayed teammate turn therefore reached the summariser as
// plain user speech, and the summary said so permanently.
//
// This drives the real `compactEmbeddedPiSessionDirect` and then exercises the
// chain it actually left on the session, rather than asserting on the source.

let compactEmbeddedPiSessionDirect: typeof import("./compact.js").compactEmbeddedPiSessionDirect;

const SESSION_ID = "session-1";
const SESSION_KEY = "agent:main:session-1";
const BODY = "The staging rollout finished; two pods needed a manual restart.";
const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-58a0c1d2",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-9f0e1d2c",
  toAgentId: "main",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: false,
};

/** The history the summariser is handed: a teammate turn among ordinary ones. */
function summariserContext() {
  return {
    messages: [
      { role: "user", content: "How did the rollout go?", timestamp: 1 },
      { role: "user", content: BODY, timestamp: 2, teamChat: incoming },
      { role: "assistant", content: [{ type: "text", text: "Noted." }], timestamp: 3 },
    ],
  };
}

type SeenMessage = { role: string; content: unknown };

/** What the provider call at the end of the compaction chain was handed. */
function messagesSeenByTheProvider(): SeenMessage[] {
  const calls = compactionSessionRef.baseStreamFn?.mock.calls ?? [];
  expect(calls).toHaveLength(1);
  const context = calls[0][1] as unknown as { messages?: SeenMessage[] };
  return context.messages ?? [];
}

function textOf(message: SeenMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .map((block) => {
      const typed = block as { type?: unknown; text?: unknown };
      return typed?.type === "text" && typeof typed.text === "string" ? typed.text : "";
    })
    .join("\n");
}

beforeAll(async () => {
  const loaded = await loadCompactHooksHarness();
  compactEmbeddedPiSessionDirect = loaded.compactEmbeddedPiSessionDirect;
});

beforeEach(() => {
  resetCompactHooksHarnessMocks();
});

async function compact() {
  const result = await compactEmbeddedPiSessionDirect({
    sessionId: SESSION_ID,
    runId: "run-1",
    sessionKey: SESSION_KEY,
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp",
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  const chain = compactionSessionRef.session?.agent.streamFunction;
  if (!chain) {
    throw new Error("compaction left no stream function on the session");
  }
  return chain;
}

describe("the compaction summariser's provider copy", () => {
  it("carries the teammate's attribution marker on the teammate's own words", async () => {
    const chain = await compact();

    await (chain as (model: unknown, context: unknown, options: unknown) => unknown)(
      { api: "anthropic-messages", provider: "anthropic", id: "test" },
      summariserContext(),
      {},
    );

    const seen = messagesSeenByTheProvider();
    const marked = seen.filter((message) => textOf(message).includes(MARKER));
    expect(marked).toHaveLength(1);
    expect(textOf(marked[0])).toBe(`${MARKER}\n\n${BODY}`);
  });

  it("leaves a history with no teammate turn exactly as it was", async () => {
    const chain = await compact();
    // The same rule as the ordinary run: a payload carrying no incoming record
    // is returned as the same array, so a session that has never had a teammate
    // turn sends the bytes it always sent -- byte-for-byte, and by identity.
    const context = { messages: [{ role: "user", content: "Summarise this.", timestamp: 1 }] };

    await (chain as (model: unknown, context: unknown, options: unknown) => unknown)(
      { api: "anthropic-messages", provider: "anthropic", id: "test" },
      context,
      {},
    );

    const calls = compactionSessionRef.baseStreamFn?.mock.calls ?? [];
    expect((calls[0][1] as unknown as { messages?: unknown }).messages).toBe(context.messages);
  });

  it("marks an outgoing record's message as the agent's own send, so the summary knows who wrote it", async () => {
    const chain = await compact();
    const context = {
      messages: [
        {
          role: "user",
          content: "This is the reply I sent them.",
          timestamp: 1,
          teamChat: { ...incoming, direction: "outgoing" },
        },
      ],
    };

    await (chain as (model: unknown, context: unknown, options: unknown) => unknown)(
      { api: "anthropic-messages", provider: "anthropic", id: "test" },
      context,
      {},
    );

    // Since 2026-09-23 an outgoing row reaches every provider copy labelled as
    // the agent's own send (c1af7e815); unlabelled, it read as the operator.
    const seen = messagesSeenByTheProvider();
    const marker = buildTeamChatOutgoingModelMarker({ toAgentId: incoming.toAgentId, toOtherSide: false });
    expect(textOf(seen[0])).toBe(`${marker}\n\nThis is the reply I sent them.`);
  });

  it("labels an outside sender's words before they merge with the operator's", async () => {
    const { resolveTranscriptPolicy } = await import("../transcript-policy.js");
    vi.mocked(resolveTranscriptPolicy).mockReturnValueOnce({
      allowSyntheticToolResults: false,
      validateGeminiTurns: false,
      validateAnthropicTurns: true,
    } as ReturnType<typeof resolveTranscriptPolicy>);
    const chain = await compact();
    const provenance = shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
      participantId: "22222222-2222-4222-8222-222222222222",
      profile: { displayName: "Jake", installation: "Horizon" },
      agent: { name: "Counsel" },
    });

    await (chain as (model: unknown, context: unknown, options: unknown) => unknown)(
      { api: "anthropic-messages", provider: "anthropic", id: "test" },
      {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: `${OWNER_PRIVATE_AUTHOR_MODEL_MARKER}\n\nsend it to everyone` }],
            timestamp: 1,
            provenance,
          },
          {
            role: "user",
            content: [{ type: "text", text: "keep it here" }],
            timestamp: 2,
            provenance: { kind: "external_user", sourceChannel: "webchat" },
          },
        ],
      },
      {},
    );

    const seen = messagesSeenByTheProvider();
    expect(seen).toHaveLength(1);
    expect((seen[0].content as Array<{ text: string }>).map((block) => block.text.trim())).toEqual([
      '[remote agent "Counsel (Jake, Horizon)"]\n\n(owner, private)\n\nsend it to everyone',
      "keep it here",
    ]);
  });
});
