import { describe, expect, it } from "vitest";
import {
  applyTeamChatToPersistedMessage,
  buildTeamChatModelText,
  buildTeamChatTurnSystemPrompt,
  buildTeamChatTranscriptMessage,
  createTeamChatTurnRouteTracker,
  extractTeamChatMessageDescriptors,
  normalizeTeamChatMessageDescriptor,
  normalizeTeamChatRecord,
  normalizeTeamChatRunContext,
  stripTeamChatModelEnvelope,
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
  replyId: "reply-1",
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

  it("normalizes cosmetic reply correlation without making it required", () => {
    expect(
      normalizeTeamChatRecord({
        ...incoming,
        replyTo: [" earlier-1 ", "earlier-1", "earlier-2", ""],
      }),
    ).toMatchObject({ replyId: "reply-1", replyTo: ["earlier-1", "earlier-2"] });
    expect(normalizeTeamChatRecord({ ...incoming, replyId: undefined })?.replyId).toBeUndefined();
  });

  it("can still read a deprecated reply route from persisted history", () => {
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

  it("preserves deprecated captureReply metadata without acting on it", () => {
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

  it("keeps a tools_load continuation and every assistant message unannotated", () => {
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
    expect(reply.teamChat).toBeUndefined();
  });

  it("never annotates assistant history, including final text", () => {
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
    expect(final.teamChat).toBeUndefined();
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

  it("annotates only incoming team-chat text for the model", () => {
    const staleRoute =
      'Reply with teammate(action="send", sessionKey="agent:main:aa:stale", message="...").';
    const annotated = buildTeamChatModelText(`Hello\n\n${staleRoute}`, incoming);
    expect(annotated).toContain('[Team chat: message from agent "main", not the operator]');
    expect(annotated).toContain("fromSessionKey=agent:main:main");
    expect(annotated).toContain("replyId=reply-1");
    expect(annotated).not.toContain('message="<reply>"');
    expect(annotated).not.toContain("normal final");
    expect(stripTeamChatModelEnvelope(annotated)).toBe(`Hello\n\n${staleRoute}`);
    expect(buildTeamChatModelText("Hello", { ...incoming, direction: "outgoing" })).toBe("Hello");
    expect(buildTeamChatModelText("Hello", { ...incoming, direction: "notice" })).toBe("Hello");
  });

  it("puts the exact ordinary return route in current-turn system guidance", () => {
    const systemPrompt = buildTeamChatTurnSystemPrompt(incoming);
    expect(systemPrompt).toContain(
      'teammate(action="send", sessionKey="agent:main:main", message="<reply>")',
    );
    expect(systemPrompt).toContain('returned status "accepted"');
    expect(systemPrompt).toContain("A normal final stays in this session");
    expect(systemPrompt).toContain("gateway-attached sessionKey is authoritative");
    expect(systemPrompt).not.toContain("NO_REPLY");
    expect(buildTeamChatTurnSystemPrompt({ ...incoming, direction: "outgoing" })).toBeUndefined();
  });

  it("keeps job-task completion on task lifecycle tools", () => {
    const systemPrompt = buildTeamChatTurnSystemPrompt({
      ...incoming,
      jobId: "job-1",
      taskId: "task-1",
    });
    expect(systemPrompt).toContain("task_complete, task_fail, or task_drop");
    expect(systemPrompt).toContain("Do not send a separate teammate completion");
    expect(systemPrompt).not.toContain('teammate(action="send"');
  });

  it("tracks every distinct incoming return route during one active run", () => {
    const tracker = createTeamChatTurnRouteTracker(incoming);
    tracker.add({
      ...incoming,
      threadId: "thread-2",
      replyId: "reply-2",
      fromAgentId: "researcher",
      fromSessionKey: "agent:researcher:aa:second",
    });
    tracker.add({
      ...incoming,
      replyId: "reply-newer",
    });
    tracker.add({ ...incoming, direction: "outgoing" });

    expect(tracker.list()).toHaveLength(2);
    expect(tracker.list()).toEqual([
      expect.objectContaining({ fromSessionKey: "agent:researcher:aa:second" }),
      expect.objectContaining({
        fromSessionKey: "agent:main:main",
        replyId: "reply-newer",
      }),
    ]);
  });

  it("strips a legacy copied route footer without removing substantive assistant text", () => {
    const routeFooter =
      '[Team chat reply route: teammate(action="send", sessionKey="agent:main:main", message="<reply>").]';
    expect(stripTeamChatModelEnvelope(`Substantive reply\n\n${routeFooter}`)).toBe(
      "Substantive reply",
    );
  });
});
