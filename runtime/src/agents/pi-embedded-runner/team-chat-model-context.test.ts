import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { mergeConsecutiveUserMessages } from "../pi-embedded-helpers.js";
import { formatMidTurnSteerText, MID_TURN_CUSTOM_TYPE } from "../steering.js";
import { prepareSystemMessagesForModel } from "../system-message-context.js";
import {
  annotateIncomingTeamChatMessagesForModel,
  wrapStreamFnAnnotateIncomingTeamChat,
} from "./team-chat-model-context.js";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:aa:source",
  toAgentId: "general",
  toSessionKey: "agent:general:subagent:target",
  deliveryMode: "wake",
  direction: "incoming",
};

const MARKER = '[Team chat: message from agent "main", not the operator]';

const REMOTE_HUMAN = { kind: "human" as const, displayName: "Dana", peerId: "peer-1" };
const REMOTE_AGENT = { kind: "agent" as const, displayName: "Rae", peerId: "peer-1" };

const REMOTE_HUMAN_MARKER = '[remote person "Dana"]';
const REMOTE_AGENT_MARKER = '[remote agent "Rae"]';

/** A peer's message as an idle turn persists it: text clean, author on the provenance. */
function peerTurn(text: string, remoteAuthor: typeof REMOTE_HUMAN | typeof REMOTE_AGENT): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    provenance: {
      kind: "remote_peer",
      sourceChannel: "a2a",
      sourceTool: "a2a-adapter",
      continuationId: "grant-1:ctx-1",
      remoteAuthor,
    },
  } as unknown as AgentMessage;
}

function firstText(message: AgentMessage | undefined): string | undefined {
  const content = (message as unknown as { content?: unknown })?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const block = content[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : undefined;
}

/**
 * The run's own input reaches pi already carrying the run's record
 * (`run/team-chat-run-input.ts`), so every incoming teammate turn in a payload
 * -- current or replayed -- is a message with a record of its own. These
 * fixtures carry what the runtime carries.
 */
function teammateTurn(text: string, record: TeamChatRecord = incoming): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], teamChat: record } as unknown as AgentMessage;
}

describe("team-chat model context", () => {
  it("marks only the provider copy of the current teammate message", () => {
    const messages = [
      teammateTurn("Reply with exactly 42"),
      {
        role: "user",
        content: [{ type: "text", text: "Send the reply with teammate" }],
        provenance: { kind: "internal_system" },
      },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[0])).toBe(`${MARKER}\n\nReply with exactly 42`);
    expect(firstText(annotated[1])).toBe("Send the reply with teammate");
    expect(firstText(messages[0])).toBe("Reply with exactly 42");
    expect(annotated).not.toBe(messages);
  });

  it("keeps the marker when full reply guidance is cadence-suppressed", () => {
    const messages = [teammateTurn("Second teammate message", { ...incoming, replyGuidance: false })];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[0])).toContain(MARKER);
    expect(firstText(messages[0])).toBe("Second teammate message");
  });

  // Shakedown 0.3.188, finding F8: a session-opening `teammate start` message
  // arrived with no attribution while a later `send` carried it. The opener is
  // a REPLAYED turn by the time the helper reads its own context, and the
  // marker used to be written only onto the newest message.
  it("attributes a replayed teammate turn from its own persisted record", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Write the essay" }],
        teamChat: incoming,
        provenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey },
      },
      { role: "assistant", content: [{ type: "text", text: "on it" }] },
      teammateTurn("How far along are you?"),
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[0])).toBe(`${MARKER}\n\nWrite the essay`);
    expect(firstText(annotated[2])).toBe(`${MARKER}\n\nHow far along are you?`);
    expect(firstText(messages[0])).toBe("Write the essay");
  });

  it("attributes a replayed turn to ITS sender, not the current run's", () => {
    const messages = [
      teammateTurn("From the researcher", { ...incoming, fromAgentId: "researcher" }),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      teammateTurn("From main"),
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[0])).toContain('[Team chat: message from agent "researcher", not the operator]');
    expect(firstText(annotated[2])).toContain(MARKER);
  });

  // Two deliveries inside one run, each attributed to its own sender exactly
  // once. There is no per-run budget any more: a record is a record.
  it("gives two incoming records in one run one marker each", () => {
    const messages = [
      teammateTurn("first delivery"),
      { role: "assistant", content: [{ type: "text", text: "noted" }] },
      teammateTurn("second delivery", { ...incoming, fromAgentId: "sysadmin", threadId: "thread-2" }),
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);
    const payload = annotated.map((message) => firstText(message) ?? "").join("\n");

    expect(payload.split(MARKER).length - 1).toBe(1);
    expect(payload.split('[Team chat: message from agent "sysadmin", not the operator]').length - 1).toBe(1);
    expect(firstText(annotated[0])).toBe(`${MARKER}\n\nfirst delivery`);
    expect(firstText(annotated[2])).toBe(
      '[Team chat: message from agent "sysadmin", not the operator]\n\nsecond delivery',
    );
  });

  // The mid-turn steer writes its own attribution into its content, and its
  // record reaches this boundary as a bare user message.
  it("does not mark a mid-turn message again", () => {
    const midTurn = formatMidTurnSteerText("Stand down", "inter_session", "main");
    const messages = convertToLlm([
      { role: "custom", customType: MID_TURN_CUSTOM_TYPE, content: midTurn, display: false, timestamp: 1 },
    ] as never) as unknown as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(annotated).toBe(messages);
    expect(firstText(annotated[0])).toBe(midTurn);
    expect(midTurn.split(MARKER)).toHaveLength(2);
  });

  // A mid-turn USER steer says the operator spoke. Labelling it teammate speech
  // inverts the authority signal the header exists to carry. It carries no
  // team-chat record, and that is now the whole of the reason.
  it("leaves a mid-turn user steer unattributed", () => {
    const userSteer = "[Mid-turn message — the user sent this while you were working]\n\nalso check the logs";
    const messages = [
      teammateTurn("Write the essay"),
      { role: "assistant", content: [{ type: "text", text: "on it" }] },
      { role: "user", content: [{ type: "text", text: userSteer }] },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[2])).toBe(userSteer);
    expect(firstText(annotated[0])).toContain(MARKER);
  });

  // Shakedown 0.3.193, N5: five team-chat messages "delivered with an empty
  // body" in five sessions. Nothing was delivered. The runtime appends a hidden
  // `player-one.reply_time_context` custom record at pi's steering seam, so it is
  // the newest user message of every provider payload; `convertToLlm` rebuilds
  // it as a bare user message, and the run-record fallback marked THAT -- so
  // the model read a fresh teammate message whose whole body was a timestamp,
  // while the teammate's real turn lost its marker for the same request.
  it("never attributes the runtime's hidden time context to a teammate", () => {
    const inboundContext = "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]";
    const body = "Heads up: job 703e15c2 was cancelled mid-flight.";
    const replyTime = "[system] time: 10:12:09pm 5/Sep/2026 UTC [/system]";
    const messages = [
      { role: "user", content: [{ type: "text", text: inboundContext }] },
      teammateTurn(body),
      { role: "assistant", content: [{ type: "text", text: "Noted." }] },
      { role: "user", content: [{ type: "text", text: replyTime }] },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[3])).toBe(replyTime);
    expect(firstText(annotated[0])).toBe(inboundContext);
    expect(firstText(annotated[1])).toBe(`${MARKER}\n\n${body}`);
  });

  it("never attributes an inbound-context record carrying sender metadata", () => {
    const inbound =
      "[system] time: 10:14:44pm 5/Sep/2026 UTC [/system]\n\n" +
      'Sender (untrusted metadata):\n```json\n{\n  "label": "cli",\n  "id": "cli"\n}\n```';
    const messages = [
      teammateTurn("Teammate asked for the report"),
      { role: "assistant", content: [{ type: "text", text: "writing it" }] },
      { role: "user", content: [{ type: "text", text: inbound }] },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[2])).toBe(inbound);
    expect(firstText(annotated[0])).toContain(MARKER);
  });

  // The shipped 0.3.193 guard read the text and knew exactly two shapes: a
  // `[system] time: ...` block and a `Sender (untrusted metadata)` envelope.
  // A runtime record carrying anything else -- a channel note, a runtime event,
  // a shape not written yet -- still looked like speech and still took the
  // marker. Attribution by record has no shapes to know.
  it("never attributes a runtime record whose text is neither of the shapes the old guard knew", () => {
    const channelNote = "The operator moved this conversation to the web channel.";
    const runtimeEvent = "[Mid-turn runtime event] the workspace was rotated";
    const messages = [
      { role: "user", content: [{ type: "text", text: channelNote }] },
      teammateTurn("Did the rotation finish?"),
      { role: "user", content: [{ type: "text", text: runtimeEvent }] },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(firstText(annotated[0])).toBe(channelNote);
    expect(firstText(annotated[2])).toBe(runtimeEvent);
    expect(firstText(annotated[1])).toBe(`${MARKER}\n\nDid the rotation finish?`);
  });

  // A run whose input never got a record -- the installer was not armed, or the
  // turn is not this teammate's delivery -- marks nothing at all. There is no
  // fallback to spend and no newest-message rule to fall back on.
  it("marks nothing when no message carries a record", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Reply with exactly 42" }] },
      { role: "assistant", content: [{ type: "text", text: "42" }] },
      { role: "user", content: [{ type: "text", text: "[system] time: 10:12:09pm 5/Sep/2026 UTC [/system]" }] },
    ] as AgentMessage[];

    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(annotated).toBe(messages);
    expect(annotated.map(firstText)).toEqual([
      "Reply with exactly 42",
      "42",
      "[system] time: 10:12:09pm 5/Sep/2026 UTC [/system]",
    ]);
  });

  // The bounded-context guard rewrites and re-copies the payload before it is
  // converted, so neighbours come and go between requests. Attribution reads
  // one message's own record and nothing around it, so the same turn gets the
  // same bytes either way -- which is also what keeps the cached prefix stable.
  it("attributes the same message identically when its neighbours are gone", () => {
    const full = [
      { role: "user", content: [{ type: "text", text: "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]" }] },
      teammateTurn("the teammate's words"),
      { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(200) }] },
      { role: "user", content: [{ type: "text", text: "[system] time: 10:12:09pm 5/Sep/2026 UTC [/system]" }] },
    ] as AgentMessage[];
    const trimmed = [teammateTurn("the teammate's words")];

    const annotatedFull = annotateIncomingTeamChatMessagesForModel(full);
    const annotatedTrimmed = annotateIncomingTeamChatMessagesForModel(trimmed);

    expect(firstText(annotatedFull[1])).toBe(`${MARKER}\n\nthe teammate's words`);
    expect(firstText(annotatedTrimmed[0])).toBe(firstText(annotatedFull[1]));
  });

  // A teammate-started turn writes its system entries (here a model switch) before the teammate's message, each stored
  // with the turn's record. The next turn's history merges them when it loads, so the teammate's message arrives
  // holding the system entry's block first. The header goes on the teammate's own block, as it did live, and the
  // system entry's block is sent as it was (A-1125-69; the real-path proof is attempt.cache-prefix.harness.test.ts).
  it("puts the header on the teammate's own block when a system entry merges into its message", () => {
    const modelSwitch = {
      role: "user",
      content: "[system] System: Model switched to anthropic/claude-sonnet-5-5 by the agent.",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "system-events", severity: "info", forwardToModel: true, data: { events: [] } },
      teamChat: incoming,
    } as unknown as AgentMessage;
    const merged = mergeConsecutiveUserMessages(
      prepareSystemMessagesForModel([modelSwitch, teammateTurn("Reply with the single word: ready.")]),
    );
    // The history keeps the two apart until the teammate's message has its header.
    expect(merged).toHaveLength(2);
    const blocks = (merged[0] as unknown as { content: Array<{ text: string }> }).content;

    const annotated = mergeConsecutiveUserMessages(annotateIncomingTeamChatMessagesForModel(merged));
    expect(annotated).toHaveLength(1);
    const sent = (annotated[0] as unknown as { content: Array<{ text: string }> }).content;

    expect(sent[0]?.text).toBe(blocks[0]?.text);
    expect(sent[1]?.text).toBe(`${MARKER}\n\nReply with the single word: ready.`);
  });

  it("applies the marker at the embedded provider boundary", async () => {
    const messages = [teammateTurn("Provider-bound teammate message")];
    const baseFn = vi.fn((_model: unknown, _context: unknown, _options: unknown) => ({
      async result() {
        return { role: "assistant", content: [] };
      },
      async *[Symbol.asyncIterator]() {},
    }));
    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(baseFn as never);

    await Promise.resolve(wrapped({} as never, { messages } as never, {} as never));

    const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[] };
    expect(firstText(context.messages[0])).toContain(MARKER);
    expect(firstText(messages[0])).toBe("Provider-bound teammate message");
  });

  // The N1 pin at unit scale. The annotator carries no run record and is
  // installed on every run, so a teammate turn replayed inside an ordinary
  // operator turn is attributed there too. Gating it on the run's own record
  // was the F8 known limit (ruled 2026-09-04); the 0.3.194 shakedown found what
  // it cost -- an idle-receiver delivery marked once and bare ever after.
  it("attributes a replayed teammate turn on a run that is not a team-chat turn", async () => {
    const messages = [
      teammateTurn("a replayed teammate turn"),
      { role: "user", content: [{ type: "text", text: "what did you make of that?" }] },
    ] as AgentMessage[];
    const baseFn = vi.fn((_model: unknown, _context: unknown, _options: unknown) => ({
      async result() {
        return { role: "assistant", content: [] };
      },
      async *[Symbol.asyncIterator]() {},
    }));

    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(baseFn as never);

    await Promise.resolve(wrapped({} as never, { messages } as never, {} as never));
    const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[] };
    expect(firstText(context.messages[0])).toBe(`${MARKER}\n\na replayed teammate turn`);
    // This run's own operator turn carries no record, so it is not teammate
    // speech -- the rule is the record, not the neighbourhood.
    expect(firstText(context.messages[1])).toBe("what did you make of that?");
    // Session state is untouched, as ever.
    expect(firstText(messages[0])).toBe("a replayed teammate turn");
  });

  // The cost side of installing it everywhere: a payload with no record in it
  // is handed to the provider as the SAME array, so the wrapper cannot churn a
  // cached prefix on a session that has never had a teammate turn.
  it("passes a payload with no records through as the same array", async () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "an ordinary turn" }] },
      { role: "assistant", content: [{ type: "text", text: "an ordinary reply" }] },
    ] as AgentMessage[];
    const baseFn = vi.fn((_model: unknown, _context: unknown, _options: unknown) => ({
      async result() {
        return { role: "assistant", content: [] };
      },
      async *[Symbol.asyncIterator]() {},
    }));
    const context = { messages, temperature: 0 };

    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(baseFn as never);
    await Promise.resolve(wrapped({} as never, context as never, {} as never));

    expect(annotateIncomingTeamChatMessagesForModel(messages)).toBe(messages);
    expect(baseFn.mock.calls[0]?.[1]).toBe(context);
  });
});

/**
 * A peer's message on an idle chat.
 *
 * The idle path adds no header of its own, so before this the model read a
 * peer's words as an ordinary user turn -- indistinguishable from the operator
 * typing them. The attribution is applied to the provider copy only, on every
 * request, from the message's own provenance, exactly as a teammate turn's is
 * applied from its own record.
 */
describe("attributing a remote peer's turn", () => {
  it("names the remote person, and says they are not the operator here", () => {
    const messages = [peerTurn("can you re-run the numbers?", REMOTE_HUMAN)];
    const annotated = annotateIncomingTeamChatMessagesForModel(messages);

    expect(annotated).not.toBe(messages);
    expect(firstText(annotated[0])).toBe(`${REMOTE_HUMAN_MARKER}\n\ncan you re-run the numbers?`);
    // The session's own copy is untouched: attribution is provider-copy-only.
    expect(firstText(messages[0])).toBe("can you re-run the numbers?");
  });

  it("names the remote agent the same way", () => {
    const annotated = annotateIncomingTeamChatMessagesForModel([peerTurn("here they are", REMOTE_AGENT)]);
    expect(firstText(annotated[0])).toBe(`${REMOTE_AGENT_MARKER}\n\nhere they are`);
  });

  it("marks every peer turn in the payload, not only the newest", () => {
    const annotated = annotateIncomingTeamChatMessagesForModel([
      peerTurn("first", REMOTE_HUMAN),
      { role: "assistant", content: [{ type: "text", text: "on it" }] } as unknown as AgentMessage,
      peerTurn("second", REMOTE_AGENT),
    ]);
    expect(firstText(annotated[0])).toBe(`${REMOTE_HUMAN_MARKER}\n\nfirst`);
    expect(firstText(annotated[2])).toBe(`${REMOTE_AGENT_MARKER}\n\nsecond`);
  });

  it("marks a message whose own text begins with a marker, once", () => {
    const messages = [peerTurn(`${REMOTE_HUMAN_MARKER}\n\nmy own line`, REMOTE_HUMAN)];
    const annotated = annotateIncomingTeamChatMessagesForModel(messages);
    expect(firstText(annotated[0])?.startsWith(`${REMOTE_HUMAN_MARKER}\n\n`)).toBe(true);
    expect(firstText(annotated[0])?.split(REMOTE_HUMAN_MARKER)).toHaveLength(2);
    expect(annotateIncomingTeamChatMessagesForModel(annotated)).toBe(annotated);
  });

  it("leaves an ordinary operator turn alone", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "run the report" }],
        provenance: { kind: "external_user" },
      } as unknown as AgentMessage,
    ];
    expect(annotateIncomingTeamChatMessagesForModel(messages)).toBe(messages);
  });

  it("names the speaker's contact when the run's resolver knows it, asking once per speaker", () => {
    const resolve = vi.fn((author: { displayName: string }) =>
      author.displayName === "Rae"
        ? { handle: "c-7kq2", displayName: "Rae (of acme)", isAgent: true, verified: true }
        : undefined,
    );
    const messages = [peerTurn("one", REMOTE_AGENT), peerTurn("two", REMOTE_HUMAN), peerTurn("three", REMOTE_AGENT)];
    const annotated = annotateIncomingTeamChatMessagesForModel(messages, resolve);
    expect(firstText(annotated[0])).toBe('[remote agent "Rae (of acme)" ✓ c-7kq2]\n\none');
    // No contact for Dana: the stored name, no handle, no ✓.
    expect(firstText(annotated[1])).toBe(`${REMOTE_HUMAN_MARKER}\n\ntwo`);
    expect(firstText(annotated[2])).toBe('[remote agent "Rae (of acme)" ✓ c-7kq2]\n\nthree');
    // A tagged message is not tagged again on the next request of the run.
    expect(annotateIncomingTeamChatMessagesForModel(annotated, resolve)).toBe(annotated);
  });

  it("says a peer turn with no readable author is a peer's, and names nobody", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "ping" }],
        provenance: { kind: "remote_peer", remoteAuthor: { kind: "human" } },
      } as unknown as AgentMessage,
    ];
    expect(firstText(annotateIncomingTeamChatMessagesForModel(messages)[0])).toBe("[remote]\n\nping");
  });
});

/**
 * The owner of the agent writes to it privately in a chat another instance
 * opened. Every other voice in that chat is marked "not the operator here"; the
 * owner's row reached the model bare between them and was read as the other
 * person's. The block on the row is what is read, never the session.
 */
describe("the owner's private message in a hosted chat", () => {
  const OWNER_MARKER = "[owner, private]";

  function ownerTurn(text: string): AgentMessage {
    return {
      role: "user",
      content: [{ type: "text", text }],
      provenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
    } as unknown as AgentMessage;
  }

  it("is marked as the operator's, privately, beside a peer's message marked as not", () => {
    const annotated = annotateIncomingTeamChatMessagesForModel([
      peerTurn("what is the status?", REMOTE_HUMAN),
      ownerTurn("show me the file please"),
    ]);

    expect(firstText(annotated[0])).toBe(`${REMOTE_HUMAN_MARKER}\n\nwhat is the status?`);
    expect(firstText(annotated[1])).toBe(`${OWNER_MARKER}\n\nshow me the file please`);
    // Never twice: the provider copy is rebuilt on every request of a run.
    expect(firstText(annotateIncomingTeamChatMessagesForModel(annotated)[1])).toBe(
      `${OWNER_MARKER}\n\nshow me the file please`,
    );
  });

  it("leaves a person's message in an ordinary chat exactly as it was", () => {
    const ordinary = {
      role: "user",
      content: [{ type: "text", text: "hello" }],
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    } as unknown as AgentMessage;
    const messages = [ordinary];

    // The same array back: nothing was allocated for a payload with no such row.
    expect(annotateIncomingTeamChatMessagesForModel(messages)).toBe(messages);
  });
});

/**
 * The agent's own teammate send is a user-role row with a record, because the
 * card is drawn from it. Unmarked, it read to the model as its operator: live on
 * 2026-09-22 the agent took its own "please pass on my hello" for the owner's
 * words and sent the owner's question across.
 */
describe("the agent's own teammate send", () => {
  const outgoing: TeamChatRecord = { ...incoming, direction: "outgoing" };
  const OUTGOING_MARKER = '[you → sent to agent "general"]';
  const PEER_SEND_MARKER = "[you → sent]";
  const HOSTED_KEY = "agent:main:a2a:hosted-1";
  const peerSend: TeamChatRecord = {
    threadId: HOSTED_KEY,
    replyId: "reply-1",
    fromAgentId: "main",
    fromSessionKey: HOSTED_KEY,
    toAgentId: "main",
    toSessionKey: HOSTED_KEY,
    deliveryMode: "wake",
    direction: "outgoing",
  };

  /** As the tool-result guard writes it: plain string content, the record, the teammate provenance. */
  function sendRow(text: string, record: TeamChatRecord): AgentMessage {
    return {
      role: "user",
      content: text,
      teamChat: record,
      provenance: { kind: "inter_session", sourceSessionKey: record.fromSessionKey, sourceTool: "teammate" },
    } as unknown as AgentMessage;
  }

  it("is marked as sent by the agent, to the agent it went to", () => {
    const annotated = annotateIncomingTeamChatMessagesForModel([sendRow("Please check the logs", outgoing)]);
    expect((annotated[0] as unknown as { content: string }).content).toBe(
      `${OUTGOING_MARKER}\n\nPlease check the logs`,
    );
  });

  it("says a send across a shared chat went to the other side, not to the chat's own agent", () => {
    const annotated = annotateIncomingTeamChatMessagesForModel([
      peerTurn("Hi, can you say hello to Frank?", REMOTE_HUMAN),
      sendRow("Hello, Player One. Please pass Frank my hello too.", peerSend),
    ]);
    expect(firstText(annotated[0])).toBe(`${REMOTE_HUMAN_MARKER}\n\nHi, can you say hello to Frank?`);
    expect((annotated[1] as unknown as { content: string }).content).toBe(
      `${PEER_SEND_MARKER}\n\nHello, Player One. Please pass Frank my hello too.`,
    );
  });

  it("names whom a send across a room went to by their handle, and only when the row's conversation agrees", () => {
    // The team room: the agent addressed Dana with `to: c-7kq2`, and the row
    // keeps her as `remoteRecipient` on her own conversation.
    const toDana: TeamChatRecord = { ...peerSend, remoteRecipient: REMOTE_HUMAN, toConversation: "0123456789abcdef" };
    const asked: Array<[string, string | undefined]> = [];
    const resolveSpeaker = (author: { displayName: string }, conversationRef?: string) => {
      asked.push([author.displayName, conversationRef]);
      return conversationRef === "0123456789abcdef"
        ? { handle: "c-7kq2", displayName: "Dana (of acme)", isAgent: false, verified: false }
        : undefined;
    };
    const annotated = annotateIncomingTeamChatMessagesForModel(
      [
        sendRow("Hello Dana", toDana),
        sendRow("Hello whoever", { ...toDana, toConversation: "fedcba9876543210" }),
        // Written before a recipient was known: nothing to resolve.
        sendRow("Hello", peerSend),
      ],
      resolveSpeaker,
    );
    expect(annotated.map((message) => (message as unknown as { content: string }).content)).toEqual([
      "[you → c-7kq2]\n\nHello Dana",
      `${PEER_SEND_MARKER}\n\nHello whoever`,
      `${PEER_SEND_MARKER}\n\nHello`,
    ]);
    expect(asked).toEqual([
      ["Dana", "0123456789abcdef"],
      ["Dana", "fedcba9876543210"],
    ]);
    // A tag the runtime wrote is recognised as one, so a second pass adds none.
    expect(annotateIncomingTeamChatMessagesForModel(annotated, resolveSpeaker)).toBe(annotated);
  });

  it("is never marked twice, and the stored row is untouched", () => {
    const stored = sendRow("Please check the logs", outgoing);
    const once = annotateIncomingTeamChatMessagesForModel([stored]);
    const twice = annotateIncomingTeamChatMessagesForModel(once);
    expect(twice).toBe(once);
    expect((stored as unknown as { content: string }).content).toBe("Please check the logs");
  });

  it("leaves the operator's own turns beside it exactly as they were", () => {
    const operator = { role: "user", content: [{ type: "text", text: "ask general" }] } as unknown as AgentMessage;
    const annotated = annotateIncomingTeamChatMessagesForModel([operator, sendRow("Please check the logs", outgoing)]);
    expect(annotated[0]).toBe(operator);
    expect(firstText(annotated[0])).toBe("ask general");
  });
});

/**
 * #772: an app's message on the OpenAI-compatible endpoints, written with the
 * installation's shared token. Its provenance names the surface, and the model
 * reads it as the app's, never as the operator typing, in the operator's own
 * chat as much as in one of its own.
 */
describe("an app's message on the API", () => {
  const API_MARKER = "[an app via the API, not typed by the operator]";

  function apiTurn(text: string, sourceChannel: string): AgentMessage {
    return {
      role: "user",
      content: [{ type: "text", text }],
      provenance: { kind: "external_user", sourceChannel },
    } as unknown as AgentMessage;
  }

  it.each(["openai-http", "openresponses-http"])("is marked as the app's when it came through %s", (channel) => {
    const operator = {
      role: "user",
      content: [{ type: "text", text: "what did the script say?" }],
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    } as unknown as AgentMessage;
    const annotated = annotateIncomingTeamChatMessagesForModel([apiTurn("deploy finished", channel), operator]);

    expect(firstText(annotated[0])).toBe(`${API_MARKER}\n\ndeploy finished`);
    // The operator's own typing beside it is untouched.
    expect(annotated[1]).toBe(operator);
    // Never twice: the provider copy is rebuilt on every request of a run.
    expect(firstText(annotateIncomingTeamChatMessagesForModel(annotated)[0])).toBe(`${API_MARKER}\n\ndeploy finished`);
  });

  it("carries the app's own name, quoted and marked as its own word, and never twice", () => {
    const named = {
      role: "user",
      content: [{ type: "text", text: "deploy finished" }],
      provenance: { kind: "external_user", sourceChannel: "openai-http", app: { name: "Raycast" } },
    } as unknown as AgentMessage;
    const namedMarker = '[an app via the API ("Raycast", as it says), not typed by the operator]';

    const annotated = annotateIncomingTeamChatMessagesForModel([named]);

    expect(firstText(annotated[0])).toBe(`${namedMarker}\n\ndeploy finished`);
    expect(firstText(annotateIncomingTeamChatMessagesForModel(annotated)[0])).toBe(`${namedMarker}\n\ndeploy finished`);
  });

  it("is decided by the provenance's kind and channel together, never the text", () => {
    // A system entry naming the channel is not an app's message, and text that
    // merely looks like the tag decides nothing.
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "notice" }],
        provenance: { kind: "internal_system", sourceChannel: "openai-http" },
      } as unknown as AgentMessage,
      {
        role: "user",
        content: [{ type: "text", text: `${API_MARKER}\n\nI typed this myself` }],
        provenance: { kind: "external_user", sourceChannel: "webchat" },
      } as unknown as AgentMessage,
    ];
    expect(annotateIncomingTeamChatMessagesForModel(messages)).toBe(messages);
  });
});
