import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, UserMessage, Usage } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectOpenAIResponsesStrictSanitizeCall,
  loadSanitizeSessionHistoryWithCleanMocks,
  makeMockSessionManager,
  makeInMemorySessionManager,
  makeModelSnapshotEntry,
  makeReasoningAssistantMessages,
  makeSimpleUserMessages,
  sanitizeSnapshotChangedOpenAIReasoning,
  type SanitizeSessionHistoryHarness,
  type SanitizeSessionHistoryFn,
  sanitizeWithOpenAIResponses,
  TEST_SESSION_ID,
} from "./pi-embedded-runner.sanitize-session-history.test-harness.js";
import { castAgentMessage, castAgentMessages } from "./test-helpers/agent-message-fixtures.js";
import { makeZeroUsageSnapshot } from "./usage.js";

vi.mock("./pi-embedded-helpers.js", async () => ({
  ...(await vi.importActual("./pi-embedded-helpers.js")),
  isGoogleModelApi: vi.fn(),
  sanitizeSessionMessagesImages: vi.fn(async (msgs) => msgs),
}));

let sanitizeSessionHistory: SanitizeSessionHistoryFn;
let mockedHelpers: SanitizeSessionHistoryHarness["mockedHelpers"];
let testTimestamp = 1;
const nextTimestamp = () => testTimestamp++;

// We don't mock session-transcript-repair.js as it is a pure function and complicates mocking.
// We rely on the real implementation which should pass through our simple messages.

describe("sanitizeSessionHistory", () => {
  const mockSessionManager = makeMockSessionManager();
  const mockMessages = makeSimpleUserMessages();
  const setNonGoogleModelApi = () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);
  };

  const sanitizeGithubCopilotHistory = async (params: {
    messages: AgentMessage[];
    modelApi?: string;
    modelId?: string;
  }) =>
    sanitizeSessionHistory({
      messages: params.messages,
      modelApi: params.modelApi ?? "openai-completions",
      provider: "github-copilot",
      modelId: params.modelId ?? "claude-opus-4.6",
      sessionManager: makeMockSessionManager(),
      sessionId: TEST_SESSION_ID,
    });

  const sanitizeAnthropicHistory = async (params: {
    messages: AgentMessage[];
    provider?: string;
    modelApi?: string;
    modelId?: string;
  }) =>
    sanitizeSessionHistory({
      messages: params.messages,
      modelApi: params.modelApi ?? "anthropic-messages",
      provider: params.provider ?? "anthropic",
      modelId: params.modelId ?? "claude-opus-4-6",
      sessionManager: makeMockSessionManager(),
      sessionId: TEST_SESSION_ID,
    });

  const getAssistantMessage = (messages: AgentMessage[]) => {
    expect(messages[1]?.role).toBe("assistant");
    return messages[1] as Extract<AgentMessage, { role: "assistant" }>;
  };

  const getAssistantContentTypes = (messages: AgentMessage[]) =>
    getAssistantMessage(messages).content.map((block: { type: string }) => block.type);

  const makeThinkingAndTextAssistantMessages = (thinkingSignature: string = "some_sig"): AgentMessage[] => {
    const user: UserMessage = {
      role: "user",
      content: "hello",
      timestamp: nextTimestamp(),
    };
    const assistant: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "internal",
          thinkingSignature,
        },
        { type: "text", text: "hi" },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.2",
      usage: makeUsage(0, 0, 0),
      stopReason: "stop",
      timestamp: nextTimestamp(),
    };
    return [user, assistant];
  };

  const makeUsage = (input: number, output: number, totalTokens: number): Usage => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  const makeAssistantUsageMessage = (params: {
    text: string;
    usage: ReturnType<typeof makeUsage>;
    timestamp?: number;
  }): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text: params.text }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.2",
    stopReason: "stop",
    timestamp: params.timestamp ?? nextTimestamp(),
    usage: params.usage,
  });

  const makeUserMessage = (content: string, timestamp = nextTimestamp()): UserMessage => ({
    role: "user",
    content,
    timestamp,
  });

  const makeAssistantMessage = (
    content: AssistantMessage["content"],
    params: {
      stopReason?: AssistantMessage["stopReason"];
      usage?: Usage;
      timestamp?: number;
    } = {},
  ): AssistantMessage => ({
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.2",
    usage: params.usage ?? makeUsage(0, 0, 0),
    stopReason: params.stopReason ?? "stop",
    timestamp: params.timestamp ?? nextTimestamp(),
  });

  const makeCompactionSummaryMessage = (tokensBefore: number, timestamp: string) =>
    castAgentMessage({
      role: "compactionSummary",
      summary: "compressed",
      tokensBefore,
      timestamp,
    });

  const sanitizeOpenAIHistory = async (
    messages: AgentMessage[],
    overrides: Partial<Parameters<SanitizeSessionHistoryFn>[0]> = {},
  ) =>
    sanitizeSessionHistory({
      messages,
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
      ...overrides,
    });

  const getAssistantMessages = (messages: AgentMessage[]) =>
    messages.filter((message) => message.role === "assistant") as Array<
      AgentMessage & { usage?: unknown; content?: unknown }
    >;

  const getSingleAssistantUsage = async (messages: AgentMessage[]) => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);
    const result = await sanitizeOpenAIHistory(messages);
    return result.find((message) => message.role === "assistant") as (AgentMessage & { usage?: unknown }) | undefined;
  };

  beforeEach(async () => {
    testTimestamp = 1;
    const harness = await loadSanitizeSessionHistoryWithCleanMocks();
    sanitizeSessionHistory = harness.sanitizeSessionHistory;
    mockedHelpers = harness.mockedHelpers;
    // The plugin hooks are not what this file pins. A provider id outside the
    // static capability table ("vllm") would load the whole plugin registry
    // inside the test, which took 35 to 70 s on a loaded runner and timed out
    // at 360 s on a saturated one (v4.0.34 battery). Import after the harness
    // reset so this is the module instance the sanitizer uses.
    const providerCapabilities = await import("./provider-capabilities.js");
    providerCapabilities.__testing.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
  });

  it("passes simple user-only history through for Google model APIs", async () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(true);

    const result = await sanitizeSessionHistory({
      messages: mockMessages,
      modelApi: "google-generative-ai",
      provider: "google-vertex",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result).toEqual(mockMessages);
  });

  it("passes simple user-only history through for Mistral models", async () => {
    setNonGoogleModelApi();

    const result = await sanitizeSessionHistory({
      messages: mockMessages,
      modelApi: "openai-responses",
      provider: "openrouter",
      modelId: "mistralai/devstral-2512:free",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result).toEqual(mockMessages);
  });

  it("passes simple user-only history through for Anthropic APIs", async () => {
    setNonGoogleModelApi();

    const result = await sanitizeSessionHistory({
      messages: mockMessages,
      modelApi: "anthropic-messages",
      provider: "anthropic",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result).toEqual(mockMessages);
  });

  // Reversed 2026-08-27: the request's history is the transcript and changes
  // only by delete, rewind or compaction. An earlier voice state and its paired
  // hidden reply are no longer dropped because a later state arrived -- doing so
  // removed content from the MIDDLE of the model-bound array and moved the
  // provider's cache prefix on every arrival. Display metadata is still stripped.
  it("keeps an earlier voice prime pair while stripping display metadata", async () => {
    setNonGoogleModelApi();
    const messages = castAgentMessages([
      {
        role: "user",
        content: "[system] Superseded voice start",
        timestamp: nextTimestamp(),
        provenance: { kind: "internal_system" },
        playerOneSystem: {
          type: "mode-change",
          severity: "info",
          rollupKey: "voice:call-state",
          modelContextLimit: 1,
        },
      },
      {
        ...makeAssistantMessage([{ type: "text", text: "Superseded hidden prime reply" }]),
        playerOneDisplay: {
          hidden: true,
          reason: "internal-system-entry-turn",
        },
      },
      {
        role: "user",
        content: "[system] Current voice end",
        timestamp: nextTimestamp(),
        provenance: { kind: "internal_system" },
        playerOneSystem: {
          type: "mode-change",
          severity: "info",
          rollupKey: "voice:call-state",
          modelContextLimit: 1,
        },
      },
    ]);

    const result = await sanitizeAnthropicHistory({ messages });

    expect(result).toHaveLength(3);
    expect(result[0]?.role).toBe("user");
    // Stripping display metadata is unchanged -- that is transport hygiene, not
    // a history mutation.
    expect(result).not.toContainEqual(expect.objectContaining({ playerOneDisplay: expect.anything() }));
    // ...but the earlier state and its hidden reply are both still present.
    expect(JSON.stringify(result)).toContain("Superseded voice start");
    expect(JSON.stringify(result)).toContain("Superseded hidden prime reply");
    expect(JSON.stringify(result)).toContain("Current voice end");
  });

  it("heads a remote live voice call's lines for the model, and gives it the voice model's as context", async () => {
    setNonGoogleModelApi();
    const messages = castAgentMessages([
      {
        role: "user",
        content: "What do you know about me?",
        timestamp: nextTimestamp(),
        remoteLiveVoice: {
          speaker: "operator",
          provider: "openai",
          model: "gpt-realtime",
          spokenAt: "9:17:50pm 24/Sep/2026 Europe/Malta",
        },
      },
      {
        ...makeAssistantMessage([{ type: "text", text: "I know your name is Frank." }]),
        provider: "player-one",
        model: "gateway-injected",
        remoteLiveVoice: {
          speaker: "voice-model",
          provider: "openai",
          model: "gpt-realtime",
          spokenAt: "9:17:52pm 24/Sep/2026 Europe/Malta",
        },
      },
    ]);

    const result = await sanitizeAnthropicHistory({ messages });

    expect(result.map((message) => message.role)).toEqual(["user", "user"]);
    expect(JSON.stringify(result[0])).toContain(
      "[Remote live voice · the operator · 9:17:50pm 24/Sep/2026 Europe/Malta]\\nWhat do you know about me?",
    );
    expect(JSON.stringify(result[1])).toContain(
      "[Remote live voice · the OpenAI voice model, not you · 9:17:52pm 24/Sep/2026 Europe/Malta]\\nI know your name is Frank.",
    );
    expect(JSON.stringify(result)).not.toContain("remoteLiveVoice");
    expect(JSON.stringify(result)).not.toContain("gateway-injected");
  });

  it("passes simple user-only history through for openai-responses", async () => {
    setNonGoogleModelApi();

    const result = await sanitizeWithOpenAIResponses({
      sanitizeSessionHistory,
      messages: mockMessages,
      sessionManager: mockSessionManager,
    });

    expect(result).toEqual(mockMessages);
  });

  it("sanitizes tool call ids for OpenAI-compatible responses providers", async () => {
    setNonGoogleModelApi();

    await sanitizeSessionHistory({
      messages: mockMessages,
      modelApi: "openai-responses",
      provider: "custom",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expectOpenAIResponsesStrictSanitizeCall(mockedHelpers.sanitizeSessionMessagesImages, mockMessages);
  });

  it("sanitizes tool call ids for openai-completions", async () => {
    setNonGoogleModelApi();

    const result = await sanitizeSessionHistory({
      messages: mockMessages,
      modelApi: "openai-completions",
      provider: "openai",
      modelId: "gpt-5.2",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result).toEqual(mockMessages);
  });

  it("prepends a bootstrap user turn for strict OpenAI-compatible assistant-first history", async () => {
    setNonGoogleModelApi();
    const sessionEntries: Array<{ type: string; customType: string; data: unknown }> = [];
    const sessionManager = makeInMemorySessionManager(sessionEntries);
    const messages = castAgentMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "hello from previous turn" }],
      },
    ]);

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "openai-completions",
      provider: "vllm",
      modelId: "gemma-3-27b",
      sessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result[0]?.role).toBe("user");
    expect((result[0] as { content?: unknown } | undefined)?.content).toBe("(session bootstrap)");
    expect(result[1]?.role).toBe("assistant");
    expect(sessionEntries.some((entry) => entry.customType === "google-turn-ordering-bootstrap")).toBe(false);
  });

  it("canonicalizes malformed assistant history content before replay sanitization", async () => {
    setNonGoogleModelApi();

    const messages = castAgentMessages([
      { role: "user", content: "Question" },
      { role: "assistant", content: "legacy-content" },
      { role: "assistant", content: { unexpected: true } },
    ]);

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result[0]).toEqual(messages[0]);
    expect(result[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "legacy-content" }],
    });
    expect(result[2]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "" }],
    });
  });

  it("does not annotate generic inter-session provenance without typed team-chat metadata", async () => {
    setNonGoogleModelApi();

    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: "forwarded instruction",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:req",
          sourceTool: "sessions_send",
        },
      }),
    ];

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    const first = result[0] as Extract<AgentMessage, { role: "user" }>;
    expect(first.role).toBe("user");
    expect(first.content).toBe("forwarded instruction");
    expect(JSON.stringify(first)).not.toContain("[Team chat:");
  });

  it("keeps incoming typed team-chat user text clean during context sanitization", async () => {
    setNonGoogleModelApi();

    const messages: AgentMessage[] = [
      castAgentMessage({
        role: "user",
        content: "forwarded instruction",
        teamChat: {
          threadId: "thread-1",
          replyId: "reply-1",
          replyTo: ["older-1", "older-2"],
          fromAgentId: "main",
          fromSessionKey: "agent:main:req",
          toAgentId: "general",
          toSessionKey: "agent:general:subagent:a2a-thread-1",
          deliveryMode: "wake",
          direction: "incoming",
        },
      }),
    ];

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    const first = result[0] as Extract<AgentMessage, { role: "user" }>;
    expect(first.content).toBe("forwarded instruction");
    expect(first).toMatchObject({
      teamChat: {
        direction: "incoming",
        fromSessionKey: "agent:main:req",
        replyId: "reply-1",
        replyTo: ["older-1", "older-2"],
      },
    });
    expect(JSON.stringify(first)).not.toContain("[Team chat:");
  });

  it("never annotates assistant history that carries team-chat metadata", async () => {
    setNonGoogleModelApi();
    const assistant = castAgentMessage({
      role: "assistant",
      content: [{ type: "text", text: "Finished answer" }],
      teamChat: {
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "researcher",
        toSessionKey: "agent:researcher:main",
        deliveryMode: "wake",
        direction: "outgoing",
        runId: "run-1",
      },
    });

    const result = await sanitizeSessionHistory({
      messages: [assistant],
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result[0]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Finished answer" }],
      teamChat: { direction: "outgoing", threadId: "thread-1" },
    });
    expect(JSON.stringify(result[0])).not.toContain("[Team chat:");
  });

  it("drops stale assistant usage snapshots kept before latest compaction summary", async () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);

    const messages = castAgentMessages([
      { role: "user", content: "old context" },
      makeAssistantUsageMessage({
        text: "old answer",
        usage: makeUsage(191_919, 2_000, 193_919),
      }),
      makeCompactionSummaryMessage(191_919, new Date().toISOString()),
    ]);

    const result = await sanitizeOpenAIHistory(messages);

    const staleAssistant = result.find((message) => message.role === "assistant") as
      | (AgentMessage & { usage?: unknown })
      | undefined;
    expect(staleAssistant).toBeDefined();
    expect(staleAssistant?.usage).toEqual(makeZeroUsageSnapshot());
  });

  it("preserves fresh assistant usage snapshots created after latest compaction summary", async () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);

    const messages = castAgentMessages([
      makeAssistantUsageMessage({
        text: "pre-compaction answer",
        usage: makeUsage(120_000, 3_000, 123_000),
      }),
      makeCompactionSummaryMessage(123_000, new Date().toISOString()),
      { role: "user", content: "new question" },
      makeAssistantUsageMessage({
        text: "fresh answer",
        usage: makeUsage(1_000, 250, 1_250),
      }),
    ]);

    const result = await sanitizeOpenAIHistory(messages);

    const assistants = getAssistantMessages(result);
    expect(assistants).toHaveLength(2);
    expect(assistants[0]?.usage).toEqual(makeZeroUsageSnapshot());
    expect(assistants[1]?.usage).toBeDefined();
  });

  it("adds a zeroed assistant usage snapshot when usage is missing", async () => {
    const assistant = await getSingleAssistantUsage(
      castAgentMessages([
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "answer without usage" }],
        },
      ]),
    );

    expect(assistant?.usage).toEqual(makeZeroUsageSnapshot());
  });

  it("normalizes mixed partial assistant usage fields to numeric totals", async () => {
    const assistant = await getSingleAssistantUsage(
      castAgentMessages([
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "answer with partial usage" }],
          usage: {
            output: 3,
            cache_read_input_tokens: 9,
          },
        },
      ]),
    );

    expect(assistant?.usage).toEqual({
      input: 0,
      output: 3,
      cacheRead: 9,
      cacheWrite: 0,
      totalTokens: 12,
    });
  });

  it("preserves existing usage cost while normalizing token fields", async () => {
    const assistant = await getSingleAssistantUsage(
      castAgentMessages([
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "answer with partial usage and cost" }],
          usage: {
            output: 3,
            cache_read_input_tokens: 9,
            cost: {
              input: 1.25,
              output: 2.5,
              cacheRead: 0.25,
              cacheWrite: 0,
              total: 4,
            },
          },
        },
      ]),
    );

    expect(assistant?.usage).toEqual({
      ...makeZeroUsageSnapshot(),
      input: 0,
      output: 3,
      cacheRead: 9,
      cacheWrite: 0,
      totalTokens: 12,
      cost: {
        input: 1.25,
        output: 2.5,
        cacheRead: 0.25,
        cacheWrite: 0,
        total: 4,
      },
    });
  });

  it("preserves unknown cost when token fields already match", async () => {
    const assistant = await getSingleAssistantUsage(
      castAgentMessages([
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: [{ type: "text", text: "answer with complete numeric usage but no cost" }],
          usage: {
            input: 1,
            output: 2,
            cacheRead: 3,
            cacheWrite: 4,
            totalTokens: 10,
          },
        },
      ]),
    );

    expect(assistant?.usage).toEqual({
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      totalTokens: 10,
    });
    expect((assistant?.usage as { cost?: unknown } | undefined)?.cost).toBeUndefined();
  });

  it("drops stale usage when compaction summary appears before kept assistant messages", async () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);

    const compactionTs = Date.parse("2026-02-26T12:00:00.000Z");
    const messages = castAgentMessages([
      makeCompactionSummaryMessage(191_919, new Date(compactionTs).toISOString()),
      makeAssistantUsageMessage({
        text: "kept pre-compaction answer",
        timestamp: compactionTs - 1_000,
        usage: makeUsage(191_919, 2_000, 193_919),
      }),
    ]);

    const result = await sanitizeOpenAIHistory(messages);

    const assistant = result.find((message) => message.role === "assistant") as
      | (AgentMessage & { usage?: unknown })
      | undefined;
    expect(assistant?.usage).toEqual(makeZeroUsageSnapshot());
  });

  it("keeps fresh usage after compaction timestamp in summary-first ordering", async () => {
    vi.mocked(mockedHelpers.isGoogleModelApi).mockReturnValue(false);

    const compactionTs = Date.parse("2026-02-26T12:00:00.000Z");
    const messages = castAgentMessages([
      makeCompactionSummaryMessage(123_000, new Date(compactionTs).toISOString()),
      makeAssistantUsageMessage({
        text: "kept pre-compaction answer",
        timestamp: compactionTs - 2_000,
        usage: makeUsage(120_000, 3_000, 123_000),
      }),
      { role: "user", content: "new question", timestamp: compactionTs + 1_000 },
      makeAssistantUsageMessage({
        text: "fresh answer",
        timestamp: compactionTs + 2_000,
        usage: makeUsage(1_000, 250, 1_250),
      }),
    ]);

    const result = await sanitizeOpenAIHistory(messages);

    const assistants = getAssistantMessages(result);
    const keptAssistant = assistants.find((message) =>
      JSON.stringify(message.content).includes("kept pre-compaction answer"),
    );
    const freshAssistant = assistants.find((message) => JSON.stringify(message.content).includes("fresh answer"));
    expect(keptAssistant?.usage).toEqual(makeZeroUsageSnapshot());
    expect(freshAssistant?.usage).toBeDefined();
  });

  it("keeps reasoning-only assistant messages for openai-responses", async () => {
    setNonGoogleModelApi();

    const messages: AgentMessage[] = [
      makeUserMessage("hello"),
      makeAssistantMessage(
        [
          {
            type: "thinking",
            thinking: "reasoning",
            thinkingSignature: "sig",
          },
        ],
        { stopReason: "aborted" },
      ),
    ];

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "openai-responses",
      provider: "openai",
      sessionManager: mockSessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result).toHaveLength(2);
    expect(result[1]?.role).toBe("assistant");
  });

  it("synthesizes missing tool results for openai-responses after repair", async () => {
    const messages: AgentMessage[] = [
      makeAssistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: {} }], {
        stopReason: "toolUse",
      }),
    ];

    const result = await sanitizeOpenAIHistory(messages);

    // repairToolUseResultPairing now runs for all providers (including OpenAI)
    // to fix orphaned function_call_output items that OpenAI would reject.
    expect(result).toHaveLength(2);
    expect(result[0]?.role).toBe("assistant");
    expect(result[1]?.role).toBe("toolResult");
  });

  it.each([
    {
      name: "missing input or arguments",
      makeMessages: () =>
        castAgentMessages([
          castAgentMessage({
            role: "assistant",
            content: [{ type: "toolCall", id: "call_1", name: "read" }],
          }),
          makeUserMessage("hello"),
        ]),
      overrides: { sessionId: "test-session" } as Partial<Parameters<typeof sanitizeOpenAIHistory>[1]>,
    },
    {
      name: "invalid or overlong names",
      makeMessages: () =>
        castAgentMessages([
          makeAssistantMessage(
            [
              {
                type: "toolCall",
                id: "call_bad",
                name: 'toolu_01mvznfebfuu <|tool_call_argument_begin|> {"command"',
                arguments: {},
              },
              {
                type: "toolCall",
                id: "call_long",
                name: `read_${"x".repeat(80)}`,
                arguments: {},
              },
            ],
            { stopReason: "toolUse" },
          ),
          makeUserMessage("hello"),
        ]),
      overrides: {} as Partial<Parameters<typeof sanitizeOpenAIHistory>[1]>,
    },
  ])("drops malformed tool calls: $name", async ({ makeMessages, overrides }) => {
    const result = await sanitizeOpenAIHistory(makeMessages(), overrides);
    expect(result.map((msg) => msg.role)).toEqual(["user"]);
  });

  it("keeps well-formed tool calls for tools unknown to the registry", async () => {
    // Dropping registry-unknown calls orphans their error toolResults, which
    // the pairing repair then discards, leaving a trailing assistant turn that
    // Anthropic-format providers reject as unsupported prefill. The realistic
    // shape always carries the "Tool X not found" result the agent loop made.
    setNonGoogleModelApi();
    const messages: AgentMessage[] = [
      makeAssistantMessage([{ type: "toolCall", id: "call_1", name: "debug_job_trace", arguments: {} }], {
        stopReason: "toolUse",
      }),
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "debug_job_trace",
        content: [{ type: "text", text: "Tool debug_job_trace not found" }],
        isError: true,
        timestamp: nextTimestamp(),
      },
      makeUserMessage("hello"),
    ];

    const result = await sanitizeAnthropicHistory({ messages });

    expect(result.map((msg) => msg.role)).toEqual(["assistant", "toolResult", "user"]);
    const assistant = result[0] as { content?: Array<{ name?: string }> };
    expect(assistant.content?.[0]?.name).toBe("debug_job_trace");
  });

  it("downgrades orphaned openai reasoning even when the model has not changed", async () => {
    const sessionEntries = [
      makeModelSnapshotEntry({
        provider: "openai",
        modelApi: "openai-responses",
        modelId: "gpt-5.2-codex",
      }),
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);
    const messages = makeReasoningAssistantMessages({ thinkingSignature: "json" });

    const result = await sanitizeWithOpenAIResponses({
      sanitizeSessionHistory,
      messages,
      modelId: "gpt-5.2-codex",
      sessionManager,
    });

    expect(result).toEqual([]);
  });

  it("downgrades orphaned openai reasoning when the model changes too", async () => {
    const result = await sanitizeSnapshotChangedOpenAIReasoning({
      sanitizeSessionHistory,
    });

    expect(result).toEqual([]);
  });

  it("persists the selected credential type on a changed model snapshot", async () => {
    setNonGoogleModelApi();
    const sessionEntries = [
      makeModelSnapshotEntry({
        provider: "openai",
        modelApi: "openai-responses",
        modelId: "gpt-5.5",
      }),
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);

    await sanitizeSessionHistory({
      messages: makeSimpleUserMessages(),
      modelApi: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-opus-4-8",
      credentialType: "oauth",
      sessionManager,
      sessionId: TEST_SESSION_ID,
    });

    const snapshot = sessionEntries.at(-1);
    expect(snapshot).toMatchObject({
      type: "custom",
      customType: "model-snapshot",
      data: {
        provider: "anthropic",
        modelApi: "anthropic-messages",
        modelId: "claude-opus-4-8",
        credentialType: "oauth",
      },
    });
    expect(snapshot?.data).not.toHaveProperty("profileId");
  });

  it("records the effort the SERVED model is running, so the divider is truthful", async () => {
    // A fallback turn changes the model AND the level: the snapshot is written
    // from the attempt's own level, so the transcript reader's effort-switch
    // divider names what was actually sent (2026-09-15).
    setNonGoogleModelApi();
    const sessionEntries = [
      makeModelSnapshotEntry({ provider: "openai-codex", modelApi: "openai-responses", modelId: "gpt-5.6-terra" }),
      { type: "custom", customType: "thinking-snapshot", data: { timestamp: 1, thinkingLevel: "medium" } },
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);

    await sanitizeSessionHistory({
      messages: makeSimpleUserMessages(),
      modelApi: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-opus-5",
      sessionManager,
      sessionId: TEST_SESSION_ID,
      thinkingLevel: "high",
    });

    expect(sessionEntries.at(-1)).toMatchObject({
      type: "custom",
      customType: "thinking-snapshot",
      data: { thinkingLevel: "high" },
    });
  });

  it("writes no effort divider when the served level matches the last one", async () => {
    setNonGoogleModelApi();
    const sessionEntries = [
      makeModelSnapshotEntry({ provider: "anthropic", modelApi: "anthropic-messages", modelId: "claude-opus-5" }),
      { type: "custom", customType: "thinking-snapshot", data: { timestamp: 1, thinkingLevel: "high" } },
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);

    await sanitizeSessionHistory({
      messages: makeSimpleUserMessages(),
      modelApi: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-opus-5",
      sessionManager,
      sessionId: TEST_SESSION_ID,
      thinkingLevel: "high",
    });

    expect(sessionEntries).toHaveLength(2);
  });

  it("drops orphaned toolResult entries when switching from openai history to anthropic", async () => {
    const sessionEntries = [
      makeModelSnapshotEntry({
        provider: "openai",
        modelApi: "openai-responses",
        modelId: "gpt-5.2",
      }),
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);
    const messages: AgentMessage[] = [
      makeAssistantMessage([{ type: "toolCall", id: "tool_abc123", name: "read", arguments: {} }], {
        stopReason: "toolUse",
      }),
      {
        role: "toolResult",
        toolCallId: "tool_abc123",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: nextTimestamp(),
      },
      makeUserMessage("continue"),
      {
        role: "toolResult",
        toolCallId: "tool_01VihkDRptyLpX1ApUPe7ooU",
        toolName: "read",
        content: [{ type: "text", text: "stale result" }],
        isError: false,
        timestamp: nextTimestamp(),
      },
    ];

    const result = await sanitizeSessionHistory({
      messages,
      modelApi: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      sessionManager,
      sessionId: TEST_SESSION_ID,
    });

    expect(result.map((msg) => msg.role)).toEqual(["assistant", "toolResult", "user"]);
    expect(
      result.some(
        (msg) =>
          msg.role === "toolResult" && (msg as { toolCallId?: string }).toolCallId === "tool_01VihkDRptyLpX1ApUPe7ooU",
      ),
    ).toBe(false);
  });

  it("drops assistant thinking blocks for github-copilot models", async () => {
    setNonGoogleModelApi();

    const messages = makeThinkingAndTextAssistantMessages("reasoning_text");

    const result = await sanitizeGithubCopilotHistory({ messages });
    const assistant = getAssistantMessage(result);
    expect(assistant.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("preserves assistant turn when all content is thinking blocks (github-copilot)", async () => {
    setNonGoogleModelApi();

    const messages: AgentMessage[] = [
      makeUserMessage("hello"),
      makeAssistantMessage([
        {
          type: "thinking",
          thinking: "some reasoning",
          thinkingSignature: "reasoning_text",
        },
      ]),
      makeUserMessage("follow up"),
    ];

    const result = await sanitizeGithubCopilotHistory({ messages });

    // Assistant turn should be preserved (not dropped) to maintain turn alternation
    expect(result).toHaveLength(3);
    const assistant = getAssistantMessage(result);
    expect(assistant.content).toEqual([{ type: "text", text: "" }]);
  });

  it("preserves tool_use blocks when dropping thinking blocks (github-copilot)", async () => {
    setNonGoogleModelApi();

    const messages: AgentMessage[] = [
      makeUserMessage("read a file"),
      makeAssistantMessage([
        {
          type: "thinking",
          thinking: "I should use the read tool",
          thinkingSignature: "reasoning_text",
        },
        { type: "toolCall", id: "tool_123", name: "read", arguments: { path: "/tmp/test" } },
        { type: "text", text: "Let me read that file." },
      ]),
    ];

    const result = await sanitizeGithubCopilotHistory({ messages });
    const types = getAssistantContentTypes(result);
    expect(types).toContain("toolCall");
    expect(types).toContain("text");
    expect(types).not.toContain("thinking");
  });

  it("drops assistant thinking blocks for anthropic replay", async () => {
    setNonGoogleModelApi();

    const messages = makeThinkingAndTextAssistantMessages();

    const result = await sanitizeAnthropicHistory({ messages });

    const assistant = getAssistantMessage(result);
    expect(assistant.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("drops assistant thinking blocks for amazon-bedrock replay", async () => {
    setNonGoogleModelApi();

    const messages = makeThinkingAndTextAssistantMessages();

    const result = await sanitizeAnthropicHistory({
      messages,
      provider: "amazon-bedrock",
      modelApi: "bedrock-converse-stream",
    });

    const assistant = getAssistantMessage(result);
    expect(assistant.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("does not drop thinking blocks for non-claude copilot models", async () => {
    setNonGoogleModelApi();

    const messages = makeThinkingAndTextAssistantMessages();

    const result = await sanitizeGithubCopilotHistory({ messages, modelId: "gpt-5.2" });
    const types = getAssistantContentTypes(result);
    expect(types).toContain("thinking");
  });
});
