import { describe, expect, it } from "vitest";
import {
  applyTeamChatToPersistedMessage,
  buildTeamChatModelText,
  buildTeamChatReplyRecord,
  buildTeamChatTranscriptMessage,
  extractTeamChatMessageDescriptors,
  isSilentTeamChatReply,
  normalizeTeamChatMessageDescriptor,
  normalizeTeamChatRecord,
  normalizeTeamChatRunContext,
  type TeamChatRecord,
} from "./team-chat.js";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:main",
  toAgentId: "researcher",
  toSessionKey: "agent:researcher:subagent:a2a-thread-1",
  deliveryMode: "wake",
  direction: "incoming",
  runId: "run-1",
};

describe("team chat transcript metadata", () => {
  it("normalizes a complete record and rejects incomplete records", () => {
    expect(normalizeTeamChatRecord({ ...incoming, threadId: " thread-1 " })).toEqual(incoming);
    expect(normalizeTeamChatRecord({ ...incoming, fromAgentId: "" })).toBeUndefined();
    expect(normalizeTeamChatRecord({ ...incoming, deliveryMode: "later" })).toBeUndefined();
  });

  it("normalizes causal-chain metadata and strips retired lifecycle metadata", () => {
    expect(
      normalizeTeamChatRecord({
        ...incoming,
        chain: { id: " chain-1 ", hop: 14 },
        paused: true,
        notice: "turn_budget_paused",
      }),
    ).toEqual({ ...incoming, chain: { id: "chain-1", hop: 14 } });
    expect(normalizeTeamChatRecord({ ...incoming, chain: { id: "chain-1", hop: 0 } })).toEqual(
      incoming,
    );
  });

  it("centralizes legacy control-token suppression", () => {
    expect(isSilentTeamChatReply(" NO_REPLY ")).toBe(true);
    expect(isSilentTeamChatReply("REPLY_SKIP")).toBe(true);
    expect(isSilentTeamChatReply("ANNOUNCE_SKIP")).toBe(true);
    expect(isSilentTeamChatReply("A substantive reply")).toBe(false);
  });

  it("normalizes the private reply route used by callback delivery", () => {
    expect(
      normalizeTeamChatRunContext({
        record: incoming,
        captureReply: true,
        replyRoute: {
          deliver: true,
          channel: " telegram ",
          accountId: " primary ",
          to: " operator-chat ",
          threadId: " 42 ",
        },
      }),
    ).toMatchObject({
      record: incoming,
      captureReply: true,
      replyRoute: {
        deliver: true,
        channel: "telegram",
        accountId: "primary",
        to: "operator-chat",
        threadId: "42",
      },
    });
    expect(
      normalizeTeamChatRunContext({
        record: incoming,
        replyRoute: { deliver: "yes", channel: "telegram" },
      })?.replyRoute,
    ).toBeUndefined();
  });

  it("preserves an explicit callback-only captureReply false", () => {
    expect(
      normalizeTeamChatRunContext({
        record: incoming,
        captureReply: false,
        runId: "target-run-1",
      }),
    ).toMatchObject({ captureReply: false, runId: "target-run-1" });
  });

  it("attaches incoming metadata to the persisted user message", () => {
    const message = applyTeamChatToPersistedMessage(
      { role: "user", content: "Please inspect this.", timestamp: 123 },
      { record: { ...incoming, runId: "provisional-run" }, captureReply: true, runId: "run-1" },
    ) as unknown as Record<string, unknown>;
    expect(message.teamChat).toEqual(incoming);
  });

  it("keeps a tools_load continuation internal while preserving reply capture", () => {
    const context = {
      record: incoming,
      captureReply: true,
      runId: "continuation-run",
      sessionKey: incoming.toSessionKey,
    };
    const continuation = applyTeamChatToPersistedMessage(
      {
        role: "user",
        content: "[[oc:tools-loaded]]",
        timestamp: 123,
        provenance: {
          kind: "internal_system",
          sourceSessionKey: incoming.toSessionKey,
          sourceTool: "tools_load",
        },
      } as never,
      context,
    ) as unknown as Record<string, unknown>;
    const reply = applyTeamChatToPersistedMessage(
      {
        role: "assistant",
        content: [{ type: "text", text: "The requested result." }],
        stopReason: "stop",
      } as never,
      context,
    ) as unknown as Record<string, unknown>;

    expect(continuation.teamChat).toBeUndefined();
    expect(reply.teamChat).toEqual(
      buildTeamChatReplyRecord(incoming, {
        runId: "continuation-run",
        sessionKey: incoming.toSessionKey,
      }),
    );
  });

  it("attaches swapped metadata only to the final assistant reply", () => {
    const intermediate = applyTeamChatToPersistedMessage(
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
        stopReason: "toolUse",
      } as never,
      { record: incoming, captureReply: true, runId: "run-1" },
    ) as unknown as Record<string, unknown>;
    expect(intermediate.teamChat).toBeUndefined();

    const final = applyTeamChatToPersistedMessage(
      {
        role: "assistant",
        content: [{ type: "text", text: "I found it." }],
        stopReason: "stop",
      } as never,
      {
        record: incoming,
        captureReply: true,
        runId: "run-1",
        sessionKey: "agent:researcher:subagent:a2a-thread-1",
      },
    ) as unknown as Record<string, unknown>;
    expect(final.teamChat).toEqual(
      buildTeamChatReplyRecord(incoming, {
        runId: "run-1",
        sessionKey: "agent:researcher:subagent:a2a-thread-1",
      }),
    );
  });

  it("keeps the same causal hop on the reply and callback", () => {
    const record = { ...incoming, chain: { id: "chain-1", hop: 9 } };
    expect(buildTeamChatReplyRecord(record, { runId: "run-1" })).toMatchObject({
      direction: "outgoing",
      chain: { id: "chain-1", hop: 9 },
    });
  });

  it("does not tag assistant commentary on a receive-only wake run", () => {
    const message = applyTeamChatToPersistedMessage(
      {
        role: "assistant",
        content: [{ type: "text", text: "I will follow up." }],
        stopReason: "stop",
      } as never,
      { record: incoming, captureReply: false, runId: "run-1" },
    ) as unknown as Record<string, unknown>;
    expect(message.teamChat).toBeUndefined();
  });

  it("normalizes synthetic message descriptors", () => {
    expect(
      normalizeTeamChatMessageDescriptor({
        message: "Hello",
        teamChat: incoming,
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
        },
      }),
    ).toMatchObject({ message: "Hello", teamChat: incoming });
  });

  it("extracts internal descriptors from tool details without dropping public details", () => {
    const extracted = extractTeamChatMessageDescriptors({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "oc_agent_chat",
      content: [{ type: "text", text: "Delivered" }],
      details: {
        status: "completed",
        teamChatMessages: [{ message: "Hello", teamChat: incoming }],
      },
    } as never);
    expect(extracted.descriptors).toHaveLength(1);
    expect((extracted.message as unknown as { details?: unknown }).details).toEqual({
      status: "completed",
    });
    expect(buildTeamChatTranscriptMessage(extracted.descriptors[0], 123)).toMatchObject({
      role: "user",
      content: "Hello",
      timestamp: 123,
      teamChat: incoming,
    });
  });

  it("builds direction-aware model annotations", () => {
    expect(buildTeamChatModelText("Hello", incoming)).toContain(
      'message from agent "main", not the operator',
    );
    expect(buildTeamChatModelText("Hello", { ...incoming, direction: "outgoing" })).toContain(
      'you sent this to agent "researcher"',
    );
  });
});
