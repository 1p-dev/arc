import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import {
  canonicalizeAssistantContent,
  dropFailedAssistantTurns,
  isFailedAssistantMessage,
  sanitizeToolCallInputs,
  sanitizeToolUseResultPairing,
  repairToolUseResultPairing,
  stripToolResultDetails,
  stripTrailingAssistantPrefillTurns,
} from "./session-transcript-repair.js";
import { prepareSystemMessagesForModel } from "./system-message-context.js";
import { castAgentMessage, castAgentMessages } from "./test-helpers/agent-message-fixtures.js";

const TOOL_CALL_BLOCK_TYPES = new Set(["toolCall", "toolUse", "functionCall"]);

function getAssistantToolCallBlocks(messages: AgentMessage[]) {
  const assistant = messages[0] as Extract<AgentMessage, { role: "assistant" }> | undefined;
  if (!assistant || !Array.isArray(assistant.content)) {
    return [] as Array<{ type?: unknown; id?: unknown; name?: unknown }>;
  }
  return assistant.content.filter((block) => {
    const type = (block as { type?: unknown }).type;
    return typeof type === "string" && TOOL_CALL_BLOCK_TYPES.has(type);
  }) as Array<{ type?: unknown; id?: unknown; name?: unknown }>;
}

describe("sanitizeToolUseResultPairing", () => {
  const buildDuplicateToolResultInput = (opts?: { middleMessage?: unknown; secondText?: string }): AgentMessage[] =>
    castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: "first" }],
        isError: false,
      },
      ...(opts?.middleMessage ? [castAgentMessage(opts.middleMessage)] : []),
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: opts?.secondText ?? "second" }],
        isError: false,
      },
    ]);

  it("moves tool results directly after tool calls and inserts missing results", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_1", name: "read", arguments: {} },
          { type: "toolCall", id: "call_2", name: "exec", arguments: {} },
        ],
      },
      { role: "user", content: "user message that should come after tool use" },
      {
        role: "toolResult",
        toolCallId: "call_2",
        toolName: "exec",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
    ]);

    const out = sanitizeToolUseResultPairing(input);
    expect(out[0]?.role).toBe("assistant");
    expect(out[1]?.role).toBe("toolResult");
    expect((out[1] as { toolCallId?: string }).toolCallId).toBe("call_1");
    expect(out[2]?.role).toBe("toolResult");
    expect((out[2] as { toolCallId?: string }).toolCallId).toBe("call_2");
    expect(out[3]?.role).toBe("user");
  });

  it("repairs blank tool result names from matching tool calls", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "   ",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
    ]);

    const out = sanitizeToolUseResultPairing(input);
    const toolResult = out.find((message) => message.role === "toolResult") as {
      toolName?: string;
    };

    expect(toolResult?.toolName).toBe("read");
  });

  it("drops duplicate tool results for the same id within a span", () => {
    const input = castAgentMessages([...buildDuplicateToolResultInput(), { role: "user", content: "ok" }]);

    const out = sanitizeToolUseResultPairing(input);
    expect(out.filter((m) => m.role === "toolResult")).toHaveLength(1);
  });

  it("drops duplicate tool results for the same id across the transcript", () => {
    const input = buildDuplicateToolResultInput({
      middleMessage: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      secondText: "second (duplicate)",
    });

    const out = sanitizeToolUseResultPairing(input);
    const results = out.filter((m) => m.role === "toolResult") as Array<{
      toolCallId?: string;
    }>;
    expect(results).toHaveLength(1);
    expect(results[0]?.toolCallId).toBe("call_1");
  });

  it("drops orphan tool results that do not match any tool call", () => {
    const input = castAgentMessages([
      { role: "user", content: "hello" },
      {
        role: "toolResult",
        toolCallId: "call_orphan",
        toolName: "read",
        content: [{ type: "text", text: "orphan" }],
        isError: false,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
      },
    ]);

    const out = sanitizeToolUseResultPairing(input);
    expect(out.some((m) => m.role === "toolResult")).toBe(false);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("skips tool call extraction for assistant messages with stopReason 'error'", () => {
    // When an assistant message has stopReason: "error", its tool_use blocks may be
    // incomplete/malformed. We should NOT create synthetic tool_results for them,
    // as this causes API 400 errors: "unexpected tool_use_id found in tool_result blocks"
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_error", name: "exec", arguments: {} }],
        stopReason: "error",
      },
      { role: "user", content: "something went wrong" },
    ]);

    const result = repairToolUseResultPairing(input);

    // Should NOT add synthetic tool results for errored messages
    expect(result.added).toHaveLength(0);
    // The assistant message should be passed through unchanged
    expect(result.messages[0]?.role).toBe("assistant");
    expect(result.messages[1]?.role).toBe("user");
    expect(result.messages).toHaveLength(2);
  });

  it("skips tool call extraction for assistant messages with stopReason 'aborted'", () => {
    // When a request is aborted mid-stream, the assistant message may have incomplete
    // tool_use blocks (with partialJson). We should NOT create synthetic tool_results.
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_aborted", name: "Bash", arguments: {} }],
        stopReason: "aborted",
      },
      { role: "user", content: "retrying after abort" },
    ]);

    const result = repairToolUseResultPairing(input);

    // Should NOT add synthetic tool results for aborted messages
    expect(result.added).toHaveLength(0);
    // Messages should be passed through without synthetic insertions
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]?.role).toBe("assistant");
    expect(result.messages[1]?.role).toBe("user");
  });

  it("still repairs tool results for normal assistant messages with stopReason 'toolUse'", () => {
    // Normal tool calls (stopReason: "toolUse" or "stop") should still be repaired
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_normal", name: "read", arguments: {} }],
        stopReason: "toolUse",
      },
      { role: "user", content: "user message" },
    ]);

    const result = repairToolUseResultPairing(input);

    // Should add a synthetic tool result for the missing result
    expect(result.added).toHaveLength(1);
    expect(result.added[0]?.toolCallId).toBe("call_normal");
  });

  it("drops orphan tool results that follow an aborted assistant message", () => {
    // When an assistant message is aborted, any tool results that follow should be
    // dropped as orphans (since we skip extracting tool calls from aborted messages).
    // This addresses the edge case where a partial tool result was persisted before abort.
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_aborted", name: "exec", arguments: {} }],
        stopReason: "aborted",
      },
      {
        role: "toolResult",
        toolCallId: "call_aborted",
        toolName: "exec",
        content: [{ type: "text", text: "partial result" }],
        isError: false,
      },
      { role: "user", content: "retrying" },
    ]);

    const result = repairToolUseResultPairing(input);

    // The orphan tool result should be dropped
    expect(result.droppedOrphanCount).toBe(1);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]?.role).toBe("assistant");
    expect(result.messages[1]?.role).toBe("user");
    // No synthetic results should be added
    expect(result.added).toHaveLength(0);
  });
});

describe("a tool call a gateway restart cut off", () => {
  // mai, 2026-11-12: the gateway restarted while main's `exec` ran on a Sidekick node. The call has
  // no result, and the entry the gateway wrote for the interrupted turn comes after it.
  const execCall = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_exec", name: "exec", arguments: {} }],
  };
  const restartEntry = () =>
    buildSystemEntryMessage({
      type: "gateway-restart",
      text: "The gateway restarted while this conversation was mid-response.",
      severity: "warn",
      rollupKey: "gateway-restart",
      data: { runId: "run-1", interruptedAt: 1, restartId: "restart-1", restartCount: 1, rootRunId: "run-1" },
    });
  const modeChangeEntry = () =>
    buildSystemEntryMessage({ type: "sidekick-mode-changed", text: "Sidekick disconnected" });

  const syntheticTextFor = (out: AgentMessage[], toolCallId: string): string => {
    const result = out.find(
      (message) => message.role === "toolResult" && (message as { toolCallId?: string }).toolCallId === toolCallId,
    ) as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    expect(result?.isError).toBe(true);
    return result?.content?.[0]?.text ?? "";
  };

  it("reads as the restart it was, which may or may not have finished", () => {
    const out = sanitizeToolUseResultPairing(
      castAgentMessages([execCall, modeChangeEntry(), restartEntry(), { role: "user", content: "carry on" }]),
    );

    const text = syntheticTextFor(out, "call_exec");
    expect(text).toContain("The gateway restarted while this tool call was running");
    expect(text).toContain("may or may not have finished");
    expect(text).toContain("run it again");
    expect(text).not.toContain("missing tool result");
  });

  it("reads the same when the history was converted for the model first, as a replay is", () => {
    // `prepareSystemMessagesForModel` drops the typed metadata, so the restart is told by its wire stamp.
    const converted = prepareSystemMessagesForModel(castAgentMessages([execCall, modeChangeEntry(), restartEntry()]));
    expect((converted[2] as unknown as Record<string, unknown>).playerOneSystem).toBeUndefined();

    const text = syntheticTextFor(sanitizeToolUseResultPairing(converted), "call_exec");

    expect(text).toContain("The gateway restarted while this tool call was running");
  });

  it("keeps today's wording when nothing says a restart cut the call off", () => {
    for (const following of [
      [],
      [{ role: "user", content: "hello" }],
      [modeChangeEntry()],
      // A restart entry belongs to the turn it follows, not to an earlier one.
      [{ role: "assistant", content: [{ type: "text", text: "done" }] }, restartEntry()],
    ]) {
      const out = sanitizeToolUseResultPairing(castAgentMessages([execCall, ...following]));
      expect(syntheticTextFor(out, "call_exec")).toContain("missing tool result in session history");
    }
  });

  it("words each call by its own turn: the restart is for the call it cut off, not an earlier one", () => {
    const out = sanitizeToolUseResultPairing(
      castAgentMessages([
        execCall,
        { role: "user", content: "next" },
        { role: "assistant", content: [{ type: "toolCall", id: "call_two", name: "read", arguments: {} }] },
        restartEntry(),
      ]),
    );

    expect(syntheticTextFor(out, "call_exec")).toContain("missing tool result in session history");
    expect(syntheticTextFor(out, "call_two")).toContain("The gateway restarted while this tool call was running");
  });

  it("leaves a result the call did get alone", () => {
    const real = {
      role: "toolResult",
      toolCallId: "call_exec",
      toolName: "exec",
      content: [{ type: "text", text: "built" }],
      isError: false,
    };

    const report = repairToolUseResultPairing(castAgentMessages([execCall, real, restartEntry()]));

    expect(report.added).toHaveLength(0);
    expect(report.messages[1]).toMatchObject({ toolCallId: "call_exec", isError: false });
  });
});

describe("sanitizeToolCallInputs", () => {
  function sanitizeAssistantContent(content: unknown[]) {
    return sanitizeToolCallInputs(
      castAgentMessages([
        {
          role: "assistant",
          content,
        },
      ]),
    );
  }

  function sanitizeAssistantToolCalls(content: unknown[]) {
    return getAssistantToolCallBlocks(sanitizeAssistantContent(content));
  }

  it("drops tool calls missing input or arguments", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read" }],
      },
      { role: "user", content: "hello" },
    ]);

    const out = sanitizeToolCallInputs(input);
    expect(out.map((m) => m.role)).toEqual(["user"]);
  });

  it.each([
    {
      name: "drops tool calls with missing or blank name/id",
      content: [
        { type: "toolCall", id: "call_ok", name: "read", arguments: {} },
        { type: "toolCall", id: "call_empty_name", name: "", arguments: {} },
        { type: "toolUse", id: "call_blank_name", name: "   ", input: {} },
        { type: "functionCall", id: "", name: "exec", arguments: {} },
      ],
      expectedIds: ["call_ok"],
    },
    {
      name: "drops tool calls with malformed or overlong names",
      content: [
        { type: "toolCall", id: "call_ok", name: "read", arguments: {} },
        {
          type: "toolCall",
          id: "call_bad_chars",
          name: 'toolu_01abc <|tool_call_argument_begin|> {"command"',
          arguments: {},
        },
        {
          type: "toolUse",
          id: "call_too_long",
          name: `read_${"x".repeat(80)}`,
          input: {},
        },
      ],
      expectedIds: ["call_ok"],
    },
    {
      // The agent loop answers unknown-tool calls with an error toolResult;
      // dropping the call here would orphan that result and leave the
      // conversation ending on an assistant turn (Anthropic prefill 400).
      name: "keeps well-formed tool calls for tools unknown to the registry",
      content: [
        { type: "toolCall", id: "call_ok", name: "read", arguments: {} },
        { type: "toolCall", id: "call_unknown", name: "debug_job_trace", arguments: {} },
      ],
      expectedIds: ["call_ok", "call_unknown"],
    },
  ])("$name", ({ content, expectedIds }) => {
    const toolCalls = sanitizeAssistantToolCalls(content);
    const ids = toolCalls
      .map((toolCall) => (toolCall as { id?: unknown }).id)
      .filter((id): id is string => typeof id === "string");

    expect(ids).toEqual(expectedIds);
  });

  it("keeps valid tool calls and preserves text blocks", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          { type: "text", text: "before" },
          { type: "toolUse", id: "call_ok", name: "read", input: { path: "a" } },
          { type: "toolCall", id: "call_drop", name: "read" },
        ],
      },
    ]);

    const out = sanitizeToolCallInputs(input);
    const assistant = out[0] as Extract<AgentMessage, { role: "assistant" }>;
    const types = Array.isArray(assistant.content)
      ? assistant.content.map((block) => (block as { type?: unknown }).type)
      : [];
    expect(types).toEqual(["text", "toolUse"]);
  });

  it.each([
    {
      name: "trims leading whitespace from tool names",
      content: [{ type: "toolCall", id: "call_1", name: " read", arguments: {} }],
      expectedNames: ["read"],
    },
    {
      name: "trims trailing whitespace from tool names",
      content: [{ type: "toolUse", id: "call_1", name: "exec ", input: { command: "ls" } }],
      expectedNames: ["exec"],
    },
    {
      name: "trims both leading and trailing whitespace from tool names",
      content: [
        { type: "toolCall", id: "call_1", name: " read ", arguments: {} },
        { type: "toolUse", id: "call_2", name: "  exec  ", input: {} },
      ],
      expectedNames: ["read", "exec"],
    },
  ])("$name", ({ content, expectedNames }) => {
    const toolCalls = sanitizeAssistantToolCalls(content);
    const names = toolCalls
      .map((toolCall) => (toolCall as { name?: unknown }).name)
      .filter((name): name is string => typeof name === "string");
    expect(names).toEqual(expectedNames);
  });

  it("preserves toolUse input shape for sessions_spawn when no attachments are present", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "toolUse",
            id: "call_1",
            name: "sessions_spawn",
            input: { task: "hello" },
          },
        ],
      },
    ]);

    const out = sanitizeToolCallInputs(input);
    const toolCalls = getAssistantToolCallBlocks(out) as Array<Record<string, unknown>>;

    expect(toolCalls).toHaveLength(1);
    expect(Object.hasOwn(toolCalls[0] ?? {}, "input")).toBe(true);
    expect(Object.hasOwn(toolCalls[0] ?? {}, "arguments")).toBe(false);
    expect((toolCalls[0] ?? {}).input).toEqual({ task: "hello" });
  });

  it("redacts sessions_spawn attachments for mixed-case and padded tool names", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "toolUse",
            id: "call_1",
            name: "  SESSIONS_SPAWN  ",
            input: {
              task: "hello",
              attachments: [{ name: "a.txt", content: "SECRET" }],
            },
          },
        ],
      },
    ]);

    const out = sanitizeToolCallInputs(input);
    const toolCalls = getAssistantToolCallBlocks(out) as Array<Record<string, unknown>>;

    expect(toolCalls).toHaveLength(1);
    expect((toolCalls[0] ?? {}).name).toBe("SESSIONS_SPAWN");
    const inputObj = (toolCalls[0]?.input ?? {}) as Record<string, unknown>;
    const attachments = (inputObj.attachments ?? []) as Array<Record<string, unknown>>;
    expect(attachments[0]?.content).toBe("__PLAYER_ONE_REDACTED__");
  });

  it("redacts sessions_spawn attachments carried as a tools_load call, and leaves other carried calls alone", () => {
    // #807: a spawn made before the tool was loaded is recorded as
    // tools_load({ tools: ["sessions_spawn"], call }), so its attachments sit in `call`.
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_1",
            name: "tools_load",
            arguments: {
              tools: ["sessions_spawn"],
              call: { task: "hello", attachments: [{ name: "a.txt", content: "SECRET" }] },
            },
          },
          {
            type: "toolCall",
            id: "call_2",
            name: "tools_load",
            arguments: { tools: ["write"], call: { path: "a.md", content: "kept" } },
          },
        ],
      },
    ]);

    const out = sanitizeToolCallInputs(input);
    const toolCalls = getAssistantToolCallBlocks(out) as Array<{ arguments?: Record<string, unknown> }>;

    expect(toolCalls[0]?.arguments).toEqual({
      tools: ["sessions_spawn"],
      call: { task: "hello", attachments: [{ name: "a.txt", content: "__PLAYER_ONE_REDACTED__" }] },
    });
    expect(Object.keys(toolCalls[0]?.arguments ?? {})).toEqual(["tools", "call"]);
    expect(toolCalls[1]?.arguments).toEqual({ tools: ["write"], call: { path: "a.md", content: "kept" } });
  });

  it("redacts a call carried beside several names that include sessions_spawn, which never runs but is still persisted", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_1",
            name: "tools_load",
            arguments: {
              tools: ["web_search", "sessions_spawn"],
              call: { task: "hello", attachments: [{ name: "a.txt", content: "SECRET" }] },
            },
          },
          {
            type: "toolCall",
            id: "call_2",
            name: "tools_load",
            arguments: { tools: ["write", "read"], call: { attachments: [{ name: "b.txt", content: "kept" }] } },
          },
        ],
      },
    ]);

    const out = sanitizeToolCallInputs(input);
    const toolCalls = getAssistantToolCallBlocks(out) as Array<{ arguments?: Record<string, unknown> }>;

    expect(toolCalls[0]?.arguments).toEqual({
      tools: ["web_search", "sessions_spawn"],
      call: { task: "hello", attachments: [{ name: "a.txt", content: "__PLAYER_ONE_REDACTED__" }] },
    });
    expect(JSON.stringify(out)).not.toContain("SECRET");
    expect(toolCalls[1]?.arguments).toEqual({
      tools: ["write", "read"],
      call: { attachments: [{ name: "b.txt", content: "kept" }] },
    });
  });
  it("preserves other block properties when trimming tool names", () => {
    const toolCalls = sanitizeAssistantToolCalls([
      { type: "toolCall", id: "call_1", name: " read ", arguments: { path: "/tmp/test" } },
    ]);

    expect(toolCalls).toHaveLength(1);
    expect((toolCalls[0] as { name?: unknown }).name).toBe("read");
    expect((toolCalls[0] as { id?: unknown }).id).toBe("call_1");
    expect((toolCalls[0] as { arguments?: unknown }).arguments).toEqual({ path: "/tmp/test" });
  });
});

describe("stripToolResultDetails", () => {
  it("removes details only from toolResult messages", () => {
    const input = castAgentMessages([
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        details: { internal: true },
      },
      { role: "assistant", content: [{ type: "text", text: "keep me" }], details: { no: "touch" } },
      { role: "user", content: "hello" },
    ]);

    const out = stripToolResultDetails(input) as unknown as Array<Record<string, unknown>>;

    expect(Object.hasOwn(out[0] ?? {}, "details")).toBe(false);
    expect((out[0] ?? {}).role).toBe("toolResult");

    // Non-toolResult messages are preserved as-is.
    expect(Object.hasOwn(out[1] ?? {}, "details")).toBe(true);
    expect((out[1] ?? {}).role).toBe("assistant");
    expect((out[2] ?? {}).role).toBe("user");
  });

  it("returns the same array reference when there are no toolResult details", () => {
    const input = castAgentMessages([
      { role: "assistant", content: [{ type: "text", text: "a" }] },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
      },
      { role: "user", content: "b" },
    ]);

    const out = stripToolResultDetails(input);
    expect(out).toBe(input);
  });
});

describe("stripTrailingAssistantPrefillTurns", () => {
  it("drops a trailing assistant turn without tool calls", () => {
    const input = castAgentMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "let me check" }] },
    ]);

    const out = stripTrailingAssistantPrefillTurns(input);
    expect(out.map((m) => m.role)).toEqual(["user"]);
  });

  it("drops consecutive trailing assistant turns", () => {
    const input = castAgentMessages([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "hm", thinkingSignature: "s" }],
      },
      { role: "assistant", content: [{ type: "text", text: "tail" }] },
    ]);

    const out = stripTrailingAssistantPrefillTurns(input);
    expect(out.map((m) => m.role)).toEqual(["user"]);
  });

  it("keeps a trailing assistant turn that still carries a tool call", () => {
    const input = castAgentMessages([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      },
    ]);

    const out = stripTrailingAssistantPrefillTurns(input);
    expect(out).toBe(input);
  });

  it("keeps conversations that already end on a user-role message", () => {
    const input = castAgentMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "thanks" },
    ]);

    const out = stripTrailingAssistantPrefillTurns(input);
    expect(out).toBe(input);
  });

  it("keeps a trailing toolResult message", () => {
    const input = castAgentMessages([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "debug_job_trace", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "debug_job_trace",
        content: [{ type: "text", text: "Tool debug_job_trace not found" }],
        isError: true,
      },
    ]);

    const out = stripTrailingAssistantPrefillTurns(input);
    expect(out).toBe(input);
  });
});

describe("dropFailedAssistantTurns", () => {
  const toolCallIdsOf = (messages: AgentMessage[]): string[] =>
    messages.flatMap((message) => {
      const content = (message as { role?: unknown; content?: unknown }).content;
      if ((message as { role?: unknown }).role !== "assistant" || !Array.isArray(content)) {
        return [];
      }
      return content
        .filter((block) => TOOL_CALL_BLOCK_TYPES.has(String((block as { type?: unknown }).type)))
        .map((block) => String((block as { id?: unknown }).id));
    });

  const toolResultIdsOf = (messages: AgentMessage[]): string[] =>
    messages
      .filter((message) => (message as { role?: unknown }).role === "toolResult")
      .map((message) => String((message as { toolCallId?: unknown }).toolCallId));

  const failedTurnsIn = (messages: AgentMessage[]): AgentMessage[] =>
    messages.filter((message) => isFailedAssistantMessage(message as unknown as Record<string, unknown>));

  it("removes a failed partial that is not the last message", () => {
    // The #510 witness: an attempt fails part-way, a retry answers, and the
    // partial is left sitting in the middle of the transcript.
    const input = castAgentMessages([
      { role: "user", content: [{ type: "text", text: "question" }] },
      {
        role: "assistant",
        stopReason: "error",
        content: [{ type: "text", text: "half an ans" }],
      },
      { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "follow-up" }] },
    ]);

    const result = dropFailedAssistantTurns(input);

    expect(failedTurnsIn(result)).toHaveLength(0);
    expect(result).toHaveLength(input.length - 1);
    expect(result).toEqual(input.filter((_message, index) => index !== 1));
  });

  it("removes an aborted partial on the same rule as an errored one", () => {
    const input = castAgentMessages([
      { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "cut off" }] },
      { role: "user", content: [{ type: "text", text: "again" }] },
    ]);

    expect(failedTurnsIn(dropFailedAssistantTurns(input))).toHaveLength(0);
  });

  it("removes a failed turn's tool results with it, leaving no orphan", () => {
    // An orphaned tool_result is rejected outright by strict providers (#529),
    // so the turn and the results answering its tool calls leave together.
    const input = castAgentMessages([
      {
        role: "assistant",
        stopReason: "error",
        content: [{ type: "toolCall", id: "call_failed", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_failed",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_ok", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_ok",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
    ]);

    const result = dropFailedAssistantTurns(input);

    expect(failedTurnsIn(result)).toHaveLength(0);
    const callIds = toolCallIdsOf(result);
    for (const resultId of toolResultIdsOf(result)) {
      expect(callIds).toContain(resultId);
    }
    expect(toolResultIdsOf(result)).not.toContain("call_failed");
    expect(toolResultIdsOf(result)).toContain("call_ok");
  });

  it("keeps conversation messages that sit inside a failed turn's span", () => {
    const input = castAgentMessages([
      {
        role: "assistant",
        stopReason: "error",
        content: [{ type: "toolCall", id: "call_failed", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call_failed",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
      { role: "user", content: [{ type: "text", text: "still here" }] },
      { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "answer" }] },
    ]);

    const result = dropFailedAssistantTurns(input);

    expect(result).toEqual(input.filter((_message, index) => index !== 0 && index !== 1));
  });

  it("returns the same array when there is no failed turn to drop", () => {
    const input = castAgentMessages([
      { role: "user", content: [{ type: "text", text: "question" }] },
      { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "answer" }] },
    ]);

    expect(dropFailedAssistantTurns(input)).toBe(input);
  });
});

describe("canonicalizeAssistantContent", () => {
  it("turns an appended assistant row's bare string into one text block", () => {
    const seen: unknown[] = [];
    const out = canonicalizeAssistantContent(
      castAgentMessages([
        { role: "user", content: "hello", timestamp: 1 },
        { role: "assistant", content: "hi there", timestamp: 2 },
      ]),
      (content) => seen.push(content),
    );
    expect(out[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "hi there" }], timestamp: 2 });
    expect(seen).toEqual(["hi there"]);
    // The user row may carry a bare string on pi's contract and is left alone.
    expect(out[0]).toMatchObject({ role: "user", content: "hello" });
  });

  it("hands back the same array when every assistant row already carries blocks", () => {
    const messages = castAgentMessages([
      { role: "user", content: "hello", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    ]);
    const onRepair = vi.fn();
    expect(canonicalizeAssistantContent(messages, onRepair)).toBe(messages);
    expect(onRepair).not.toHaveBeenCalled();
  });

  it("gives a row with no usable content an empty text block rather than nothing", () => {
    const out = canonicalizeAssistantContent(castAgentMessages([{ role: "assistant", content: null, timestamp: 2 }]));
    expect(out[0]).toMatchObject({ content: [{ type: "text", text: "" }] });
  });
});
