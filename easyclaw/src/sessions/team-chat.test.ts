import { describe, expect, it } from "vitest";
import {
  applyTeamChatToPersistedMessage,
  buildTeamChatModelText,
  buildTeamChatTranscriptMessage,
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
    expect(annotated).toContain('message from agent "main", not the operator');
    expect(annotated).toContain("fromSessionKey=agent:main:main");
    expect(annotated).toContain("replyId=reply-1");
    expect(annotated).toContain(
      'teammate(action="send", sessionKey="agent:main:main", message="<substantive reply>")',
    );
    expect(annotated).toContain("you MUST call teammate");
    expect(annotated).toContain("send only substantive new information");
    expect(annotated).toContain("a necessary question or action request, or a correction");
    expect(annotated).toContain("Never call teammate merely to acknowledge");
    expect(annotated).toContain("end this local turn with NO_REPLY");
    expect(annotated).toContain("Silence ends the exchange");
    expect(annotated).toContain(
      "Final assistant text stays only in this session and is not delivered to the sender",
    );
    expect(annotated).toContain("do not merely address the sender in final text");
    expect(annotated).toContain("gateway-attached route is authoritative");
    expect(annotated.lastIndexOf("agent:main:main")).toBeGreaterThan(
      annotated.lastIndexOf("agent:main:aa:stale"),
    );
    expect(stripTeamChatModelEnvelope(annotated)).toBe(`Hello\n\n${staleRoute}`);
    expect(buildTeamChatModelText("Hello", { ...incoming, direction: "outgoing" })).toBe("Hello");
    expect(buildTeamChatModelText("Hello", { ...incoming, direction: "notice" })).toBe("Hello");
  });

  it("ends acknowledgement-only team-chat turns locally without another send", () => {
    const annotated = buildTeamChatModelText("Closing acknowledged.", incoming);
    const routeFooter = annotated.slice(annotated.lastIndexOf("[Team chat reply route:"));
    expect(routeFooter).toContain("Never call teammate merely to acknowledge");
    expect(routeFooter).toContain("announce closure");
    expect(routeFooter).toContain("call no teammate and end this local turn with NO_REPLY");
    expect(routeFooter).toContain(
      'teammate(action="send", sessionKey="agent:main:main", message="<substantive reply>")',
    );
  });

  it("keeps job-task completion on task lifecycle tools", () => {
    const annotated = buildTeamChatModelText("Complete the task.", {
      ...incoming,
      jobId: "job-1",
      taskId: "task-1",
    });
    const routeFooter = annotated.slice(annotated.lastIndexOf("[Team chat reply route:"));
    expect(routeFooter).toContain("task_complete, task_fail, or task_drop");
    expect(routeFooter).toContain("do not send a separate teammate completion");
    expect(routeFooter).not.toContain('teammate(action="send"');
  });

  it("strips a copied route footer without removing substantive assistant text", () => {
    const annotated = buildTeamChatModelText("Inspect this.", incoming);
    const routeFooter = annotated.slice(annotated.lastIndexOf("[Team chat reply route:"));
    expect(stripTeamChatModelEnvelope(`Substantive reply\n\n${routeFooter}`)).toBe(
      "Substantive reply",
    );
  });
});
