import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import {
  annotateLatestIncomingTeamChatMessageForModel,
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

function firstText(message: AgentMessage | undefined): string | undefined {
  const content = (message as unknown as { content?: unknown })?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const block = content[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : undefined;
}

describe("team-chat model context", () => {
  it("marks only the provider copy of the current teammate message", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Reply with exactly 42" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Send the reply with teammate" }],
        provenance: { kind: "internal_system" },
      },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[0])).toBe(
      '[Team chat: message from agent "main", not the operator]\n\nReply with exactly 42',
    );
    expect(firstText(annotated[1])).toBe("Send the reply with teammate");
    expect(firstText(messages[0])).toBe("Reply with exactly 42");
    expect(annotated).not.toBe(messages);
  });

  it("keeps the marker when full reply guidance is cadence-suppressed", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Second teammate message" }],
      },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, {
      ...incoming,
      replyGuidance: false,
    });

    expect(firstText(annotated[0])).toContain('[Team chat: message from agent "main", not the operator]');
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
      { role: "user", content: [{ type: "text", text: "How far along are you?" }] },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[0])).toBe('[Team chat: message from agent "main", not the operator]\n\nWrite the essay');
    expect(firstText(annotated[2])).toBe(
      '[Team chat: message from agent "main", not the operator]\n\nHow far along are you?',
    );
    expect(firstText(messages[0])).toBe("Write the essay");
  });

  it("attributes a replayed turn to ITS sender, not the current run's", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "From the researcher" }],
        teamChat: { ...incoming, fromAgentId: "researcher" },
      },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "From main" }] },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[0])).toContain('[Team chat: message from agent "researcher", not the operator]');
    expect(firstText(annotated[2])).toContain('[Team chat: message from agent "main", not the operator]');
  });

  // The mid-turn steer writes its own attribution into its content. Marking it
  // again gave the model the header twice.
  it("does not mark a mid-turn envelope that already carries the header", () => {
    const midTurn =
      '[Mid-turn message from agent "main" \u2014 it arrived while you were working]\n\n' +
      '[Team chat: message from agent "main", not the operator]\n\nStand down';
    const messages = [{ role: "user", content: [{ type: "text", text: midTurn }] }] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(annotated).toBe(messages);
    expect(firstText(annotated[0])).toBe(midTurn);
  });

  // A mid-turn USER steer says the operator spoke. Labelling it teammate speech
  // inverts the authority signal the header exists to carry.
  it("leaves a mid-turn user steer unattributed and spends no fallback on it", () => {
    const userSteer = "[Mid-turn message \u2014 the user sent this while you were working]\n\nalso check the logs";
    const messages = [
      { role: "user", content: [{ type: "text", text: "Write the essay" }] },
      { role: "assistant", content: [{ type: "text", text: "on it" }] },
      { role: "user", content: [{ type: "text", text: userSteer }] },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[2])).toBe(userSteer);
    // The run's own teammate turn still gets the one fallback marker.
    expect(firstText(annotated[0])).toContain('[Team chat: message from agent "main", not the operator]');
  });

  // Shakedown 0.3.193, N5: five team-chat messages "delivered with an empty
  // body" in five sessions. Nothing was delivered. The runtime appends a hidden
  // `openclaw.reply_time_context` custom record at pi's steering seam, so it is
  // the newest user message of every provider payload; `convertToLlm` rebuilds
  // it as a bare user message, and the run-record fallback marked THAT -- so the model read
  // a fresh teammate message whose whole body was a timestamp, while the
  // teammate's real turn lost its marker for the same request.
  it("never attributes the runtime's hidden time context to a teammate", () => {
    const inboundContext = "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]";
    const body = "Heads up: job 703e15c2 was cancelled mid-flight.";
    const replyTime = "[system] time: 10:12:09pm 5/Sep/2026 UTC [/system]";
    const messages = [
      // The inbound-context record the runtime writes before the turn.
      { role: "user", content: [{ type: "text", text: inboundContext }] },
      // The teammate turn that started this run; its in-memory copy is stamped
      // only at persistence time, which is why the fallback exists at all.
      { role: "user", content: [{ type: "text", text: body }] },
      { role: "assistant", content: [{ type: "text", text: "Noted." }] },
      // Appended at the steering seam immediately before the SECOND request.
      { role: "user", content: [{ type: "text", text: replyTime }] },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[3])).toBe(replyTime);
    expect(firstText(annotated[0])).toBe(inboundContext);
    expect(firstText(annotated[1])).toBe('[Team chat: message from agent "main", not the operator]\n\n' + body);
  });

  // The inbound-context record carries the sender envelope beside the time.
  it("never attributes an inbound-context record carrying sender metadata", () => {
    const inbound =
      "[system] time: 10:14:44pm 5/Sep/2026 UTC [/system]\n\n" +
      'Sender (untrusted metadata):\n```json\n{\n  "label": "cli",\n  "id": "cli"\n}\n```';
    const messages = [
      { role: "user", content: [{ type: "text", text: "Teammate asked for the report" }] },
      { role: "assistant", content: [{ type: "text", text: "writing it" }] },
      { role: "user", content: [{ type: "text", text: inbound }] },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[2])).toBe(inbound);
    expect(firstText(annotated[0])).toContain('[Team chat: message from agent "main", not the operator]');
  });

  it("applies the marker at the embedded provider boundary", async () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Provider-bound teammate message" }],
      },
    ] as AgentMessage[];
    const baseFn = vi.fn((_model: unknown, _context: unknown, _options: unknown) => ({
      async result() {
        return { role: "assistant", content: [] };
      },
      async *[Symbol.asyncIterator]() {},
    }));
    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(baseFn as never, {
      ...incoming,
      replyGuidance: false,
    });

    await Promise.resolve(wrapped({} as never, { messages } as never, {} as never));

    const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[] };
    expect(firstText(context.messages[0])).toContain('[Team chat: message from agent "main", not the operator]');
    expect(firstText(messages[0])).toBe("Provider-bound teammate message");
  });
});
