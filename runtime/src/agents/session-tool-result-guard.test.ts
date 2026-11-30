import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";
import { castAgentMessage } from "./test-helpers/agent-message-fixtures.js";

type AppendMessage = Parameters<SessionManager["appendMessage"]>[0];

const asAppendMessage = (message: unknown) => message as AppendMessage;

const toolCallMessage = asAppendMessage({
  role: "assistant",
  content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
});

function appendToolResultText(sm: SessionManager, text: string) {
  sm.appendMessage(toolCallMessage);
  sm.appendMessage(
    asAppendMessage({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    }),
  );
}

function appendAssistantToolCall(sm: SessionManager, params: { id: string; name: string; withArguments?: boolean }) {
  const toolCall: {
    type: "toolCall";
    id: string;
    name: string;
    arguments?: Record<string, never>;
  } = {
    type: "toolCall",
    id: params.id,
    name: params.name,
  };
  if (params.withArguments !== false) {
    toolCall.arguments = {};
  }
  sm.appendMessage(
    asAppendMessage({
      role: "assistant",
      content: [toolCall],
    }),
  );
}

function getPersistedMessages(sm: SessionManager): AgentMessage[] {
  return sm
    .getEntries()
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: AgentMessage }).message);
}

function expectPersistedRoles(sm: SessionManager, expectedRoles: AgentMessage["role"][]) {
  const messages = getPersistedMessages(sm);
  expect(messages.map((message) => message.role)).toEqual(expectedRoles);
  return messages;
}

function getToolResultText(messages: AgentMessage[]): string {
  const toolResult = messages.find((m) => m.role === "toolResult") as {
    content: Array<{ type: string; text: string }>;
  };
  expect(toolResult).toBeDefined();
  const textBlock = toolResult.content.find((b: { type: string }) => b.type === "text") as {
    text: string;
  };
  return textBlock.text;
}

describe("installSessionToolResultGuard", () => {
  it("notifies only after preserving a real tool result in the transcript", () => {
    const sm = SessionManager.inMemory();
    const persisted = vi.fn(() => {
      expectPersistedRoles(sm, ["assistant", "toolResult"]);
      throw new Error("observer failed");
    });
    installSessionToolResultGuard(sm, { onToolResultPersisted: persisted });

    appendAssistantToolCall(sm, { id: "complete-1", name: "memory_system_sleep_complete" });
    expect(() =>
      sm.appendMessage(
        asAppendMessage({
          role: "toolResult",
          toolCallId: "complete-1",
          toolName: "memory_system_sleep_complete",
          content: [{ type: "text", text: '{"result":{"status":"faulted"}}' }],
          isError: false,
          timestamp: Date.now(),
        }),
      ),
    ).not.toThrow();

    expect(persisted).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "complete-1",
        toolName: "memory_system_sleep_complete",
        message: expect.objectContaining({ role: "toolResult" }),
      }),
    );
    expect(getToolResultText(getPersistedMessages(sm))).toBe('{"result":{"status":"faulted"}}');
  });

  it("inserts synthetic toolResult before non-tool message when pending", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "text", text: "error" }],
        stopReason: "error",
      }),
    );

    const messages = expectPersistedRoles(sm, ["assistant", "toolResult", "assistant"]);
    const synthetic = messages[1] as {
      toolCallId?: string;
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
    };
    expect(synthetic.toolCallId).toBe("call_1");
    expect(synthetic.isError).toBe(true);
    expect(synthetic.content?.[0]?.text).toContain("missing tool result");
  });

  it("flushes pending tool calls when asked explicitly", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    guard.flushPendingToolResults();

    expectPersistedRoles(sm, ["assistant", "toolResult"]);
  });

  it("clears pending tool calls without inserting synthetic tool results", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    guard.clearPendingToolResults();

    expectPersistedRoles(sm, ["assistant"]);
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("clears pending on user interruption when synthetic tool results are disabled", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm, {
      allowSyntheticToolResults: false,
    });

    sm.appendMessage(toolCallMessage);
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "interrupt",
        timestamp: Date.now(),
      }),
    );

    expectPersistedRoles(sm, ["assistant", "user"]);
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("does not add synthetic toolResult when a matching one exists", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "call_1",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      }),
    );

    expectPersistedRoles(sm, ["assistant", "toolResult"]);
  });

  it("backfills blank toolResult names from pending tool calls", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "   ",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      }),
    );

    const messages = expectPersistedRoles(sm, ["assistant", "toolResult"]) as Array<{
      role: string;
      toolName?: string;
    }>;
    expect(messages[1]?.toolName).toBe("read");
  });

  it("preserves ordering with multiple tool calls and partial results", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm);

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_a", name: "one", arguments: {} },
          { type: "toolUse", id: "call_b", name: "two", arguments: {} },
        ],
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolUseId: "call_a",
        content: [{ type: "text", text: "a" }],
        isError: false,
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "text", text: "after tools" }],
      }),
    );

    const messages = expectPersistedRoles(sm, [
      "assistant", // tool calls
      "toolResult", // call_a real
      "toolResult", // synthetic for call_b
      "assistant", // text
    ]);
    expect((messages[2] as { toolCallId?: string }).toolCallId).toBe("call_b");
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("flushes pending on guard when no toolResult arrived", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm);

    sm.appendMessage(toolCallMessage);
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "text", text: "hard error" }],
        stopReason: "error",
      }),
    );
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("handles toolUseId on toolResult", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolUse", id: "use_1", name: "f", arguments: {} }],
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolUseId: "use_1",
        content: [{ type: "text", text: "ok" }],
      }),
    );

    expectPersistedRoles(sm, ["assistant", "toolResult"]);
  });

  it("drops malformed tool calls missing input before persistence", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read" }],
      }),
    );

    const messages = getPersistedMessages(sm);
    expect(messages).toHaveLength(0);
  });

  it("drops malformed tool calls with invalid name tokens before persistence", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_bad_name",
            name: 'toolu_01mvznfebfuu <|tool_call_argument_begin|> {"command"',
            arguments: {},
          },
        ],
      }),
    );

    expect(getPersistedMessages(sm)).toHaveLength(0);
  });

  it("keeps tool calls for tools unknown to the current run", () => {
    // The agent loop answers unknown-tool calls with an error toolResult
    // ("Tool X not found"); dropping the call at persist time would orphan
    // that result and corrupt the transcript shape (Anthropic prefill 400).
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "debug_job_trace", arguments: {} }],
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "debug_job_trace",
        content: [{ type: "text", text: "Tool debug_job_trace not found" }],
        isError: true,
      }),
    );

    const persisted = getPersistedMessages(sm);
    expect(persisted.map((m) => m.role)).toEqual(["assistant", "toolResult"]);
    const assistant = persisted[0] as { content?: Array<{ type?: string; name?: string }> };
    expect(assistant.content?.[0]?.name).toBe("debug_job_trace");
  });

  it("flushes pending tool results when a sanitized assistant message is dropped", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    appendAssistantToolCall(sm, { id: "call_1", name: "read" });
    appendAssistantToolCall(sm, { id: "call_2", name: "read", withArguments: false });

    expectPersistedRoles(sm, ["assistant", "toolResult"]);
  });

  it("clears pending when a sanitized assistant message is dropped and synthetic results are disabled", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm, {
      allowSyntheticToolResults: false,
    });

    appendAssistantToolCall(sm, { id: "call_1", name: "read" });
    appendAssistantToolCall(sm, { id: "call_2", name: "bad name!" });

    expectPersistedRoles(sm, ["assistant"]);
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("drops older pending ids before new tool calls when synthetic results are disabled", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm, {
      allowSyntheticToolResults: false,
    });

    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_2", name: "read", arguments: {} }],
      }),
    );

    expectPersistedRoles(sm, ["assistant", "assistant"]);
    expect(guard.getPendingIds()).toEqual(["call_2"]);
  });

  it("caps oversized tool result text during persistence", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    appendToolResultText(sm, "x".repeat(500_000));

    const text = getToolResultText(getPersistedMessages(sm));
    expect(text.length).toBeLessThan(500_000);
    expect(text).toContain("truncated");
  });

  it("does not truncate tool results under the limit", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    const originalText = "small tool result";
    appendToolResultText(sm, originalText);

    const text = getToolResultText(getPersistedMessages(sm));
    expect(text).toBe(originalText);
  });

  it("blocks persistence when before_message_write returns block=true", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, {
      beforeMessageWriteHook: () => ({ block: true }),
    });

    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "hidden",
        timestamp: Date.now(),
      }),
    );

    expect(getPersistedMessages(sm)).toHaveLength(0);
  });

  it("applies before_message_write message mutations before persistence", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, {
      beforeMessageWriteHook: ({ message }) => {
        if ((message as { role?: string }).role !== "toolResult") {
          return undefined;
        }
        return {
          message: castAgentMessage({
            ...(message as unknown as Record<string, unknown>),
            content: [{ type: "text", text: "rewritten by hook" }],
          }),
        };
      },
    });

    appendToolResultText(sm, "original");

    const text = getToolResultText(getPersistedMessages(sm));
    expect(text).toBe("rewritten by hook");
  });

  it("applies before_message_write to synthetic tool-result flushes", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm, {
      beforeMessageWriteHook: ({ message }) => {
        if ((message as { role?: string }).role !== "toolResult") {
          return undefined;
        }
        return { block: true };
      },
    });

    sm.appendMessage(toolCallMessage);
    guard.flushPendingToolResults();

    const messages = getPersistedMessages(sm);
    expect(messages.map((m) => m.role)).toEqual(["assistant"]);
  });

  it("applies message persistence transform to user messages", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, {
      transformMessageForPersistence: (message) =>
        (message as { role?: string }).role === "user"
          ? castAgentMessage({
              ...(message as unknown as Record<string, unknown>),
              provenance: { kind: "inter_session", sourceTool: "sessions_send" },
            })
          : message,
    });

    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "forwarded",
        timestamp: Date.now(),
      }),
    );

    const persisted = sm.getEntries().find((e) => e.type === "message") as
      | { message?: Record<string, unknown> }
      | undefined;
    expect(persisted?.message?.role).toBe("user");
    expect(persisted?.message?.provenance).toEqual({
      kind: "inter_session",
      sourceTool: "sessions_send",
    });
  });

  // When an assistant message with toolCalls is aborted, no synthetic toolResult
  // should be created. Creating synthetic results for aborted/incomplete tool calls
  // causes API 400 errors: "unexpected tool_use_id found in tool_result blocks".
  it("does NOT create synthetic toolResult for aborted assistant messages with toolCalls", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm);

    // Aborted assistant message with incomplete toolCall
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_aborted", name: "read", arguments: {} }],
        stopReason: "aborted",
      }),
    );

    // Next message triggers flush of pending tool calls
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "are you stuck?",
        timestamp: Date.now(),
      }),
    );

    // Should only have assistant + user, NO synthetic toolResult
    const messages = getPersistedMessages(sm);
    const roles = messages.map((m) => m.role);
    expect(roles).toEqual(["assistant", "user"]);
    expect(roles).not.toContain("toolResult");
  });

  it("does NOT create synthetic toolResult for errored assistant messages with toolCalls", () => {
    const sm = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(sm);

    // Error assistant message with incomplete toolCall
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_error", name: "exec", arguments: {} }],
        stopReason: "error",
      }),
    );

    // Explicit flush should NOT create synthetic result for errored messages
    guard.flushPendingToolResults();

    const messages = getPersistedMessages(sm);
    const toolResults = messages.filter((m) => m.role === "toolResult");
    // No synthetic toolResults should exist for the errored call
    const syntheticForError = toolResults.filter((m) => (m as { toolCallId?: string }).toolCallId === "call_error");
    expect(syntheticForError).toHaveLength(0);
  });
});

describe("session turn stamping", () => {
  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
  });

  it("stamps only genuine external user conversational records", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, { sessionKey: "agent:main:turn-classifier" });

    sm.appendMessage(asAppendMessage({ role: "user", content: "hello", timestamp: Date.now() }));
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "internal",
        provenance: { kind: "internal_system" },
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "typed system entry",
        playerOneSystem: { type: "gateway-restart" },
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: [{ type: "toolResult", toolCallId: "call-1", content: "result" }],
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "[[oc:voice-warmup]] ready",
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(asAppendMessage({ role: "user", content: "/help", timestamp: Date.now() }));
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: [
          { type: "text", text: "merged" },
          { type: "text", text: "record" },
        ],
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "teammate input",
        provenance: { kind: "inter_session", sourceTool: "sessions_send" },
        timestamp: Date.now(),
      }),
    );

    expect(
      getPersistedMessages(sm).map((message) => (message as unknown as { playerOneTurn?: number }).playerOneTurn),
    ).toEqual([1, undefined, undefined, undefined, undefined, 2, 3, 4]);
  });

  it("reuses an inbound idempotency key and never lowers the latch after rewind", () => {
    const first = SessionManager.inMemory();
    installSessionToolResultGuard(first, { sessionKey: "agent:main:turn-retry" });
    first.appendMessage(
      asAppendMessage({
        role: "user",
        content: "first delivery",
        idempotencyKey: "delivery-1",
        timestamp: Date.now(),
      }),
    );
    first.appendMessage(
      asAppendMessage({
        role: "user",
        content: "retried delivery",
        idempotencyKey: "delivery-1",
        timestamp: Date.now(),
      }),
    );
    first.appendMessage(
      asAppendMessage({
        role: "user",
        content: "second delivery",
        idempotencyKey: "delivery-2",
        timestamp: Date.now(),
      }),
    );

    expect(
      getPersistedMessages(first).map((message) => (message as unknown as { playerOneTurn?: number }).playerOneTurn),
    ).toEqual([1, 1, 2]);

    const rewound = SessionManager.inMemory();
    installSessionToolResultGuard(rewound, { sessionKey: "agent:main:turn-retry" });
    rewound.appendMessage(
      asAppendMessage({
        role: "user",
        content: "after rewind",
        idempotencyKey: "delivery-3",
        timestamp: Date.now(),
      }),
    );
    expect((getPersistedMessages(rewound)[0] as unknown as { playerOneTurn?: number }).playerOneTurn).toBe(3);
  });

  it("recovers a missing latch from a bounded stamped tail", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: "existing",
        playerOneTurn: 7,
        timestamp: Date.now(),
      }),
    );
    installSessionToolResultGuard(sm, { sessionKey: "agent:main:turn-tail" });
    sm.appendMessage(asAppendMessage({ role: "user", content: "next", timestamp: Date.now() }));

    expect((getPersistedMessages(sm)[1] as unknown as { playerOneTurn?: number }).playerOneTurn).toBe(8);
  });

  it("conservatively seeds above legacy user-role rows and stamps new input once", () => {
    const db = getPlayerOneDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?)`,
    ).run("agent:main:turn-legacy", "legacy-session", now, now);
    const insertOffset = db.prepare(
      `INSERT INTO chat_history_offsets
         (sessionId, seq, byteStart, byteLen, kind, role)
       VALUES (?, ?, ?, ?, 'message', 'user')`,
    );
    insertOffset.run("legacy-session", 1, 0, 10);
    // Legacy offsets do not retain provenance. This row represents an old
    // internal-system user-role record and deliberately raises the safe base.
    insertOffset.run("legacy-session", 2, 10, 10);
    insertOffset.run("legacy-session", 3, 20, 10);

    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, { sessionKey: "agent:main:turn-legacy" });
    sm.appendMessage(asAppendMessage({ role: "user", content: "new input", timestamp: Date.now() }));

    expect((getPersistedMessages(sm)[0] as unknown as { playerOneTurn?: number }).playerOneTurn).toBe(4);
    expect(getPersistedMessages(sm)).toHaveLength(1);
  });

  it("stamps displayed mid-turn records in details and reuses their client identity", () => {
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, { sessionKey: "agent:main:turn-custom" });

    sm.appendCustomMessageEntry("player-one.mid_turn_message", "model text", false, {
      source: "user",
      displayText: "first steer",
      clientMessageId: "steer-1",
    });
    sm.appendCustomMessageEntry("player-one.mid_turn_message", "model text", false, {
      source: "user",
      displayText: "retried steer",
      clientMessageId: "steer-1",
    });
    sm.appendCustomMessageEntry("player-one.mid_turn_message", "runtime", false, {
      source: "runtime",
      displayText: "runtime notice",
      clientMessageId: "runtime-1",
    });
    sm.appendCustomMessageEntry("player-one.mid_turn_message", "model text", false, {
      source: "inter_session",
      displayText: "teammate steer",
      clientMessageId: "steer-2",
    });

    expect(
      sm
        .getEntries()
        .filter((entry) => entry.type === "custom_message")
        .map((entry) => (entry.details as { playerOneTurn?: number }).playerOneTurn),
    ).toEqual([1, 1, undefined, 2]);
  });

  it("appends an unstamped user message when 1p.db is unavailable", () => {
    const blockedPath = mkdtempSync(path.join(tmpdir(), "player-one-turn-db-failure-"));
    try {
      setPlayerOneDbPathForTests(blockedPath);
      const sm = SessionManager.inMemory();
      installSessionToolResultGuard(sm, { sessionKey: "agent:main:turn-fail-open" });
      expect(() =>
        sm.appendMessage(
          asAppendMessage({
            role: "user",
            content: "still persist",
            idempotencyKey: "delivery-fail-open",
            timestamp: Date.now(),
          }),
        ),
      ).not.toThrow();
      setPlayerOneDbPathForTests(":memory:");
      sm.appendMessage(
        asAppendMessage({
          role: "user",
          content: "same delivery retry",
          idempotencyKey: "delivery-fail-open",
          timestamp: Date.now(),
        }),
      );
      sm.appendMessage(
        asAppendMessage({
          role: "user",
          content: "later delivery",
          idempotencyKey: "delivery-after-failure",
          timestamp: Date.now(),
        }),
      );
      expect(
        getPersistedMessages(sm).map((message) => (message as unknown as { playerOneTurn?: number }).playerOneTurn),
      ).toEqual([undefined, undefined, 1]);
    } finally {
      setPlayerOneDbPathForTests(null);
      rmSync(blockedPath, { recursive: true, force: true });
    }
  });

  it("redacts run_notice callback URLs from compaction summaries before writing .jsonl to disk", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "player-one-compaction-redact-"));
    const sessionFile = path.join(dir, "session.jsonl");
    try {
      const sm = SessionManager.open(sessionFile);
      installSessionToolResultGuard(sm, { sessionKey: "agent:main:compaction-redact" });
      // Re-installing the guard must not double-wrap appendCompaction.
      installSessionToolResultGuard(sm, { sessionKey: "agent:main:compaction-redact" });

      const firstId = sm.appendMessage(
        asAppendMessage({
          role: "user",
          content: "start build",
          timestamp: Date.now(),
        }),
      );
      // Pi's SessionManager flushes the JSONL file once an assistant message arrives.
      sm.appendMessage(
        asAppendMessage({
          role: "assistant",
          content: [{ type: "text", text: "running build" }],
          timestamp: Date.now(),
        }),
      );
      const syntheticSlug = "rn_CompactDiskSynth01234567"; // secret-scan-ok: synthetic fixture
      const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
      const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
      const usage = {
        input: 100,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 140,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };

      const compactionId = sm.appendCompaction(
        `Waiting on ${syntheticUrl} with RUN_ON_NOTIFY_URL=${syntheticUrl} and LOCK_NOTIFY_URL=${syntheticUrl} beside ${telephonyUrl}`,
        firstId,
        2_000,
        { operationId: "op-disk-redact" },
        true,
        usage,
      );

      expect(compactionId).toBeTruthy();
      const rawJsonl = readFileSync(sessionFile, "utf8");
      expect(rawJsonl).not.toContain(syntheticSlug);
      expect(rawJsonl).toContain("https://arc.example.com/webhooks/***");
      expect(rawJsonl).toContain("RUN_ON_NOTIFY_URL=***");
      expect(rawJsonl).toContain("LOCK_NOTIFY_URL=***");
      expect(rawJsonl).toContain(telephonyUrl);

      const persistedCompaction = sm.getEntries().find((entry) => entry.type === "compaction");
      expect(persistedCompaction).toMatchObject({
        type: "compaction",
        firstKeptEntryId: firstId,
        tokensBefore: 2_000,
        details: { operationId: "op-disk-redact" },
        fromHook: true,
        usage,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
