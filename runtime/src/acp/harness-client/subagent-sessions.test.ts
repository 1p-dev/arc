import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import type { HarnessConnection, SessionListener } from "./connection.js";
import { type HarnessSubagentStatus, HarnessSubagentSessions, readHarnessSubagentNews } from "./subagent-sessions.js";

/**
 * A harness's own subagents as ACP sessions of their own (Frank, 21 Nov), in both shapes adapters send: the ACP
 * subagents RFD's `subagent_update` (Claude Code's adapter) and the older `subagent_spawned` and
 * `subagent_state_update` (Codex's). Shared code: nothing here names a harness.
 */

describe("a subagent's news on its parent session", () => {
  it("reads the RFD shape: the child's session, its labels, and its state in Arc's words", () => {
    expect(
      readHarnessSubagentNews({
        sessionUpdate: "subagent_update",
        sessionId: "task-1",
        title: "Review the parser",
        description: "general-purpose",
        state: { state: "running" },
        capabilities: { cancel: {} },
      }),
    ).toEqual([
      { kind: "seen", childSessionId: "task-1", title: "Review the parser", description: "general-purpose" },
      { kind: "state", childSessionId: "task-1", status: "running" },
    ]);
    const state = (raw: unknown) =>
      readHarnessSubagentNews({ sessionUpdate: "subagent_update", sessionId: "task-1", state: raw }).find(
        (news) => news.kind === "state",
      );
    expect(state({ state: "idle", stopReason: "end_turn" })).toMatchObject({ status: "done" });
    expect(state({ state: "idle", stopReason: "cancelled" })).toMatchObject({ status: "killed" });
    expect(state({ state: "idle", stopReason: "error", error: { code: -32603, message: "boom" } })).toMatchObject({
      status: "failed",
      error: "boom",
    });
    expect(state({ state: "requires_action" })).toMatchObject({ status: "running" });
    expect(state({ state: "unknown" })).toBeUndefined();
  });

  it("reads the older shape: spawned with its name, task and brief, then its end", () => {
    expect(
      readHarnessSubagentNews({
        sessionUpdate: "subagent_spawned",
        subagentSessionId: "thread-9",
        name: "worker",
        task: "Count the files",
        prompt: "Count every file under src.",
      }),
    ).toEqual([
      {
        kind: "seen",
        childSessionId: "thread-9",
        title: "worker",
        description: "Count the files",
        brief: "Count every file under src.",
      },
      { kind: "state", childSessionId: "thread-9", status: "running" },
    ]);
    expect(
      readHarnessSubagentNews({
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "thread-9",
        state: "completed",
      }),
    ).toEqual([{ kind: "state", childSessionId: "thread-9", status: "done" }]);
  });

  it("is nothing for any other update, or one that names no child", () => {
    expect(
      readHarnessSubagentNews({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }),
    ).toEqual([]);
    expect(readHarnessSubagentNews({ sessionUpdate: "subagent_update" })).toEqual([]);
    expect(readHarnessSubagentNews("nope")).toEqual([]);
  });
});

function fakeConnection() {
  const listeners = new Map<string, SessionListener>();
  const connection = {
    listensOn: (sessionId: string) => listeners.has(sessionId),
    listen: (sessionId: string, listener: SessionListener) => {
      listeners.set(sessionId, listener);
      return () => listeners.delete(sessionId);
    },
  } as unknown as HarnessConnection;
  return { connection, listeners };
}

type Recorded = {
  params: Record<string, unknown>;
  messages: string[];
  events: AcpRuntimeEvent[];
  statuses: Array<{ status: HarnessSubagentStatus; error?: string }>;
};

function sessions(readOnly = false) {
  const recorded: Recorded[] = [];
  const subagents = new HarnessSubagentSessions({
    parentSessionKey: "agent:claude:acp:parent",
    definition: CLAUDE_HARNESS,
    rules: () => ({ readOnly }),
    record: (params) => {
      const record: Recorded = { params, messages: [], events: [], statuses: [] };
      recorded.push(record);
      return {
        message: (text) => record.messages.push(text),
        event: (event) => record.events.push(event),
        status: (status, error) => record.statuses.push({ status, ...(error ? { error } : {}) }),
      };
    },
  });
  return { subagents, recorded };
}

describe("a parent session's subagents", () => {
  it("records each child once, routes its own updates to it, and follows its state", () => {
    const { connection, listeners } = fakeConnection();
    const { subagents, recorded } = sessions();
    const announce = {
      sessionUpdate: "subagent_update",
      sessionId: "task-1",
      title: "Review",
      state: { state: "running" },
    };

    expect(subagents.heard(announce, connection)).toBe(true);
    expect(subagents.heard(announce, connection)).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.params).toEqual({
      parentSessionKey: "agent:claude:acp:parent",
      harness: "claude",
      childSessionId: "task-1",
      title: "Review",
    });

    const child = listeners.get("task-1");
    child?.update({
      sessionUpdate: "session_message",
      messageId: "toolu_1",
      senderSessionId: "parent-acp",
      recipientSessionId: "task-1",
      content: [{ type: "text", text: "Read src/parser.ts." }],
    });
    child?.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two bugs." } });
    subagents.heard(
      { sessionUpdate: "subagent_update", sessionId: "task-1", state: { state: "idle", stopReason: "end_turn" } },
      connection,
    );

    expect(recorded[0]?.messages).toEqual(["Read src/parser.ts."]);
    expect(recorded[0]?.events).toEqual([
      { type: "text_delta", text: "Two bugs.", stream: "output", tag: "agent_message_chunk" },
    ]);
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }, { status: "done" }]);
  });

  it("makes the parent's step from its brief to a child and completes it with the child's report", () => {
    const { connection } = fakeConnection();
    const { subagents } = sessions();
    subagents.heard(
      { sessionUpdate: "subagent_update", sessionId: "task-1", title: "Review", state: { state: "running" } },
      connection,
    );

    const brief = subagents.stepFor({
      sessionUpdate: "session_message",
      messageId: "toolu_1",
      senderSessionId: "parent-acp",
      recipientSessionId: "task-1",
      content: [{ type: "text", text: "Read it." }],
    });
    expect(brief).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "arc-subagent:task-1:toolu_1",
      title: "Review",
      status: "in_progress",
      rawInput: { prompt: "Read it." },
      content: [{ type: "session", sessionId: "task-1" }],
    });
    const report = subagents.stepFor({
      sessionUpdate: "session_message",
      senderSessionId: "task-1",
      recipientSessionId: "parent-acp",
      content: [{ type: "text", text: "Report." }],
    });
    expect(report).toMatchObject({ toolCallId: "arc-subagent:task-1:toolu_1", status: "completed" });
    // A message between sessions that are no child of this parent is left as it came.
    expect(
      subagents.stepFor({ sessionUpdate: "session_message", recipientSessionId: "stranger", content: [] }),
    ).toBeUndefined();
  });

  it("ignores a subagent announcement naming a session the connection already listens on", () => {
    // A faulty adapter naming the parent, or another chat on a shared adapter, as a child would move that session's
    // updates and approval prompts to the child (security review of lane J, L2).
    const { connection, listeners } = fakeConnection();
    const other = { update: () => {}, lost: () => {}, readOnly: false } as unknown as SessionListener;
    listeners.set("other-chat", other);
    listeners.set("parent-acp", other);
    const { subagents, recorded } = sessions();
    subagents.heard(
      { sessionUpdate: "subagent_update", sessionId: "other-chat", state: { state: "running" } },
      connection,
    );
    subagents.heard(
      { sessionUpdate: "subagent_update", sessionId: "parent-acp", state: { state: "running" } },
      connection,
    );
    expect(recorded).toHaveLength(0);
    expect(listeners.get("other-chat")).toBe(other);
    expect(listeners.get("parent-acp")).toBe(other);
  });

  it("gives its child's approval prompts the parent's read-only rule", () => {
    const { connection, listeners } = fakeConnection();
    const { subagents } = sessions(true);
    subagents.heard({ sessionUpdate: "subagent_update", sessionId: "task-1", state: { state: "running" } }, connection);
    expect(listeners.get("task-1")?.readOnly).toBe(true);
  });

  it("is never a turn's news, and a child still running when the parent goes is failed", () => {
    const { connection, listeners } = fakeConnection();
    const { subagents, recorded } = sessions();
    expect(
      subagents.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }, connection),
    ).toBe(false);
    subagents.heard({ sessionUpdate: "subagent_spawned", subagentSessionId: "thread-9", name: "worker" }, connection);
    subagents.closed();

    expect(recorded[0]?.statuses.at(-1)).toEqual({
      status: "failed",
      error: "The harness session ended before this subagent finished.",
    });
    expect(listeners.has("thread-9")).toBe(false);
  });
});
