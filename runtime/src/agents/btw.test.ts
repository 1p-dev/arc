import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";

const streamSimpleMock = vi.fn();
const buildSessionContextMock = vi.fn();
const getLeafEntryMock = vi.fn();
const branchMock = vi.fn();
const resetLeafMock = vi.fn();
const ensurePlayerOneModelsJsonMock = vi.fn();
const discoverAuthStorageMock = vi.fn();
const discoverModelsMock = vi.fn();
const resolveModelWithRegistryMock = vi.fn();
const getApiKeyForModelMock = vi.fn();
const requireApiKeyMock = vi.fn();
const resolveSessionAuthProfileOverrideMock = vi.fn();
const getActiveEmbeddedRunSnapshotMock = vi.fn();
const diagDebugMock = vi.fn();
const ensureAuthProfileStoreMock = vi.fn();
const markAuthProfileFailureMock = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const markProfileProbeFloorMock = vi.fn(async (_params: { profileId: string; until: number }) => {});
const noteGenuineProviderRateLimitAsyncMock = vi.fn(async (_params: { provider: string; profileId: string }) => {});

function makeTwoAccountStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "key-a" },
      "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "key-b" },
    },
    usageStats: {},
  } as AuthProfileStore;
}

vi.mock("./pi-api-registry.js", () => {
  return {
    streamSimple: (...args: unknown[]) => streamSimpleMock(...args),
  };
});

// The row's request shape is simple-completion-transport's to pin; these pins are about the side question.
vi.mock("./simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
}));

vi.mock("@earendil-works/pi-coding-agent/core/session-manager", () => ({
  SessionManager: {
    open: () => ({
      getLeafEntry: getLeafEntryMock,
      branch: branchMock,
      resetLeaf: resetLeafMock,
      buildSessionContext: buildSessionContextMock,
    }),
  },
}));

vi.mock("./models-config.js", () => ({
  ensurePlayerOneModelsJson: (...args: unknown[]) => ensurePlayerOneModelsJsonMock(...args),
}));

vi.mock("./pi-model-discovery.js", () => ({
  discoverAuthStorage: (...args: unknown[]) => discoverAuthStorageMock(...args),
  discoverModels: (...args: unknown[]) => discoverModelsMock(...args),
}));

vi.mock("./pi-embedded-runner/model.js", () => ({
  resolveModelWithRegistry: (...args: unknown[]) => resolveModelWithRegistryMock(...args),
}));

vi.mock("./model-auth.js", () => ({
  getApiKeyForModel: (...args: unknown[]) => getApiKeyForModelMock(...args),
  requireApiKey: (...args: unknown[]) => requireApiKeyMock(...args),
  requireApiKeyUnlessAwsSdk: (...args: unknown[]) => requireApiKeyMock(...args),
}));

vi.mock("./pi-embedded-runner/runs.js", () => ({
  getActiveEmbeddedRunSnapshot: (...args: unknown[]) => getActiveEmbeddedRunSnapshotMock(...args),
}));

vi.mock("./auth-profiles/session-override.js", () => ({
  resolveSessionAuthProfileOverride: (...args: unknown[]) => resolveSessionAuthProfileOverrideMock(...args),
}));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: (...args: unknown[]) => ensureAuthProfileStoreMock(...args),
}));

vi.mock("../logging/diagnostic.js", () => ({
  diagnosticLogger: {
    debug: (...args: unknown[]) => diagDebugMock(...args),
  },
}));

const { runBtwSideQuestion } = await import("./btw.js");

function makeAsyncEvents(events: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

function createSessionEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "session-1",
    sessionFile: "session-1.jsonl",
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("runBtwSideQuestion", () => {
  beforeEach(() => {
    streamSimpleMock.mockReset();
    buildSessionContextMock.mockReset();
    getLeafEntryMock.mockReset();
    branchMock.mockReset();
    resetLeafMock.mockReset();
    ensurePlayerOneModelsJsonMock.mockReset();
    discoverAuthStorageMock.mockReset();
    discoverModelsMock.mockReset();
    resolveModelWithRegistryMock.mockReset();
    getApiKeyForModelMock.mockReset();
    requireApiKeyMock.mockReset();
    resolveSessionAuthProfileOverrideMock.mockReset();
    getActiveEmbeddedRunSnapshotMock.mockReset();
    diagDebugMock.mockReset();
    ensureAuthProfileStoreMock.mockReset();
    markAuthProfileFailureMock.mockReset();
    markProfileProbeFloorMock.mockReset();
    noteGenuineProviderRateLimitAsyncMock.mockReset();

    buildSessionContextMock.mockReturnValue({
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
    });
    getLeafEntryMock.mockReturnValue(null);
    resolveModelWithRegistryMock.mockReturnValue({
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      api: "anthropic-messages",
    });
    getApiKeyForModelMock.mockResolvedValue({ apiKey: "secret", mode: "api-key", source: "test" });
    requireApiKeyMock.mockReturnValue("secret");
    resolveSessionAuthProfileOverrideMock.mockResolvedValue("profile-1");
    getActiveEmbeddedRunSnapshotMock.mockReturnValue(undefined);
    ensureAuthProfileStoreMock.mockReturnValue(makeTwoAccountStore());
    markAuthProfileFailureMock.mockResolvedValue(undefined);
    markProfileProbeFloorMock.mockResolvedValue(undefined);
    noteGenuineProviderRateLimitAsyncMock.mockResolvedValue(undefined);
    providerAccountFailureTesting.setDepsForTest({
      markAuthProfileFailure: markAuthProfileFailureMock,
      markProfileProbeFloor: markProfileProbeFloorMock,
      noteGenuineProviderRateLimitAsync: noteGenuineProviderRateLimitAsyncMock,
    } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
  });

  afterEach(() => {
    providerAccountFailureTesting.setDepsForTest(null);
  });

  it("streams blocks without persisting BTW data to disk", async () => {
    const onBlockReply = vi.fn().mockResolvedValue(undefined);
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "text_delta",
          delta: "Side answer.",
          partial: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            model: "claude-sonnet-4-5",
          },
        },
        {
          type: "text_end",
          content: "Side answer.",
          contentIndex: 0,
          partial: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            model: "claude-sonnet-4-5",
          },
        },
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Side answer." }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What changed?",
      sessionEntry: createSessionEntry(),
      sessionStore: {},
      sessionKey: "agent:main:main",
      storePath: "/tmp/sessions.json",
      resolvedThinkLevel: "low",
      resolvedReasoningLevel: "off",
      blockReplyChunking: {
        minChars: 1,
        maxChars: 200,
        breakPreference: "paragraph",
      },
      resolvedBlockStreamingBreak: "text_end",
      opts: { onBlockReply },
      isNewSession: false,
    });

    expect(result).toBeUndefined();
    expect(onBlockReply).toHaveBeenCalledWith({
      text: "Side answer.",
      btw: { question: "What changed?" },
    });
  });

  it("returns a final payload when block streaming is unavailable", async () => {
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Final answer." }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What changed?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(result).toEqual({ text: "Final answer." });
  });

  it("fails when the current branch has no messages", async () => {
    buildSessionContextMock.mockReturnValue({ messages: [] });
    streamSimpleMock.mockReturnValue(makeAsyncEvents([]));

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What changed?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("No active session context.");
  });

  it("uses active-run snapshot messages for BTW context while the main run is in flight", async () => {
    buildSessionContextMock.mockReturnValue({ messages: [] });
    getActiveEmbeddedRunSnapshotMock.mockReturnValue({
      transcriptLeafId: "assistant-1",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "write some things then wait 30 seconds and write more" }],
          timestamp: 1,
        },
      ],
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(result).toEqual({ text: "323" });
    expect(streamSimpleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        systemPrompt: expect.stringContaining("ephemeral /btw side question"),
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user" }),
          expect.objectContaining({
            role: "user",
            content: [
              {
                type: "text",
                text: expect.stringContaining("<btw_side_question>\nWhat is 17 * 19?\n</btw_side_question>"),
              },
            ],
          }),
        ]),
      }),
      expect.anything(),
    );
  });

  it("uses the in-flight prompt as background only when there is no prior transcript context", async () => {
    buildSessionContextMock.mockReturnValue({ messages: [] });
    getActiveEmbeddedRunSnapshotMock.mockReturnValue({
      transcriptLeafId: null,
      messages: [],
      inFlightPrompt: "build me a tic-tac-toe game in brainfuck",
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "You're building a tic-tac-toe game in Brainfuck." }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "what are we doing?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(result).toEqual({ text: "You're building a tic-tac-toe game in Brainfuck." });
    expect(streamSimpleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            role: "user",
            content: [
              {
                type: "text",
                text: expect.stringContaining(
                  "<in_flight_main_task>\nbuild me a tic-tac-toe game in brainfuck\n</in_flight_main_task>",
                ),
              },
            ],
          }),
        ],
      }),
      expect.anything(),
    );
  });

  it("wraps the side question so the model does not treat it as a main-task continuation", async () => {
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "About 93 million miles." }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "what is the distance to the sun?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    const [, context] = streamSimpleMock.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      systemPrompt: expect.stringContaining("Do not continue, resume, or complete any unfinished task"),
    });
    expect(context).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: [
            {
              type: "text",
              text: expect.stringContaining("Ignore any unfinished task in the conversation while answering it."),
            },
          ],
        }),
      ]),
    });
  });

  it("branches away from an unresolved trailing user turn before building BTW context", async () => {
    getLeafEntryMock.mockReturnValue({
      type: "message",
      parentId: "assistant-1",
      message: { role: "user" },
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(branchMock).toHaveBeenCalledWith("assistant-1");
    expect(resetLeafMock).not.toHaveBeenCalled();
    expect(buildSessionContextMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ text: "323" });
  });

  it("branches to the active run snapshot leaf when the session is busy", async () => {
    getActiveEmbeddedRunSnapshotMock.mockReturnValue({
      transcriptLeafId: "assistant-seed",
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(branchMock).toHaveBeenCalledWith("assistant-seed");
    expect(getLeafEntryMock).not.toHaveBeenCalled();
    expect(result).toEqual({ text: "323" });
  });

  it("falls back when the active run snapshot leaf no longer exists", async () => {
    getActiveEmbeddedRunSnapshotMock.mockReturnValue({
      transcriptLeafId: "assistant-gone",
    });
    branchMock.mockImplementationOnce(() => {
      throw new Error("Entry 3235c7c4 not found");
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(branchMock).toHaveBeenCalledWith("assistant-gone");
    expect(resetLeafMock).toHaveBeenCalled();
    expect(result).toEqual({ text: "323" });
    expect(diagDebugMock).toHaveBeenCalledWith(
      expect.stringContaining("btw snapshot leaf unavailable: sessionId=session-1"),
    );
  });

  it("returns the BTW answer without appending transcript custom entries", async () => {
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(result).toEqual({ text: "323" });
    expect(buildSessionContextMock).toHaveBeenCalled();
  });

  it("does not log transcript persistence warnings because BTW no longer writes to disk", async () => {
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    const result = await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(result).toEqual({ text: "323" });
    expect(diagDebugMock).not.toHaveBeenCalledWith(expect.stringContaining("btw transcript persistence skipped"));
  });

  it("excludes tool results from BTW context to avoid replaying raw tool output", async () => {
    getActiveEmbeddedRunSnapshotMock.mockReturnValue({
      transcriptLeafId: "assistant-1",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "seed" }],
          timestamp: 1,
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "sensitive tool output" }],
          details: { raw: "secret" },
          timestamp: 2,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          timestamp: 3,
        },
      ],
    });
    streamSimpleMock.mockReturnValue(
      makeAsyncEvents([
        {
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "323" }],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            usage: {
              input: 1,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 3,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "What is 17 * 19?",
      sessionEntry: createSessionEntry(),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    const [, context] = streamSimpleMock.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      messages: [
        expect.objectContaining({ role: "user" }),
        expect.objectContaining({ role: "assistant" }),
        expect.objectContaining({ role: "user" }),
      ],
    });
    expect((context as { messages?: Array<{ role?: string }> }).messages).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "toolResult" })]),
    );
  });

  it("reports a stream error event once against the resolved account only", async () => {
    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockReturnValueOnce(
      makeAsyncEvents([
        {
          type: "error",
          reason: "error",
          error: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "error",
            errorMessage: "429 rate_limit_error: rate limit exceeded",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("429 rate_limit_error");

    expect(markAuthProfileFailureMock).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailureMock.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:acct-a",
      reason: "rate_limit",
    });
    expect(noteGenuineProviderRateLimitAsyncMock).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsyncMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-a",
    });
  });

  it("reports a thrown streamSimple failure once against the resolved account", async () => {
    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockImplementationOnce(() => {
      throw new Error("429 rate limit exceeded");
    });

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("429 rate limit exceeded");

    expect(markAuthProfileFailureMock).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsyncMock).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsyncMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-a",
    });
  });

  it("never cools an account when BTW is aborted by caller signal or stream abort event", async () => {
    const abortController = new AbortController();
    abortController.abort();
    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("429 stale body on aborted request"), { name: "AbortError" });
    });

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: { abortSignal: abortController.signal },
        isNewSession: false,
      }),
    ).rejects.toThrow();

    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockReturnValueOnce(
      makeAsyncEvents([
        {
          type: "error",
          reason: "aborted",
          error: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "aborted",
            errorMessage: "Request was aborted",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("Request was aborted");

    expect(markAuthProfileFailureMock).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsyncMock).not.toHaveBeenCalled();
  });

  it("preserves status and retryAfterMs on stream error events and skips benching on format 400", async () => {
    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockReturnValueOnce(
      makeAsyncEvents([
        {
          type: "error",
          reason: "error",
          error: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "error",
            status: 400,
            errorMessage: "400 invalid_request_error: thinking parameter not supported",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("400 invalid_request_error");

    expect(markAuthProfileFailureMock).not.toHaveBeenCalled();
    expect(markProfileProbeFloorMock).not.toHaveBeenCalled();

    getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "secret-a",
      mode: "api-key",
      source: "profile:anthropic:acct-a",
      profileId: "anthropic:acct-a",
    });
    streamSimpleMock.mockReturnValueOnce(
      makeAsyncEvents([
        {
          type: "error",
          reason: "error",
          error: {
            role: "assistant",
            content: [],
            provider: "anthropic",
            api: "anthropic-messages",
            model: "claude-sonnet-4-5",
            stopReason: "error",
            status: 429,
            retryAfterMs: 45_000,
            errorMessage: "rate limit exceeded",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        },
      ]),
    );

    await expect(
      runBtwSideQuestion({
        cfg: {} as never,
        agentDir: "/tmp/agent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        question: "What happened?",
        sessionEntry: createSessionEntry(),
        resolvedReasoningLevel: "off",
        opts: {},
        isNewSession: false,
      }),
    ).rejects.toThrow("rate limit exceeded");

    expect(markAuthProfileFailureMock).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloorMock).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloorMock.mock.calls[0]?.[0]).toMatchObject({ profileId: "anthropic:acct-a" });
    expect(noteGenuineProviderRateLimitAsyncMock).toHaveBeenCalledTimes(1);
  });

  it("fences getApiKeyForModel with allowedProfiles when the session modelOverride carries @<viaProfileId>", async () => {
    getApiKeyForModelMock.mockClear();
    resolveSessionAuthProfileOverrideMock.mockResolvedValueOnce(undefined);
    streamSimpleMock.mockReturnValue(makeAsyncEvents([{ type: "text_delta", delta: "Side answer." }]));

    await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "Quick question?",
      sessionEntry: createSessionEntry({
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-5@anthropic:via:cliproxy:a1",
        authProfileOverride: undefined,
      }),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(getApiKeyForModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedProfiles: ["anthropic:via:cliproxy:a1"],
      }),
    );
  });

  it("threads session poolId into resolveSessionAuthProfileOverride and getApiKeyForModel alongside allowedProfiles", async () => {
    getApiKeyForModelMock.mockClear();
    resolveSessionAuthProfileOverrideMock.mockClear();
    resolveSessionAuthProfileOverrideMock.mockResolvedValueOnce(undefined);
    streamSimpleMock.mockReturnValue(makeAsyncEvents([{ type: "text_delta", delta: "Pooled side answer." }]));

    await runBtwSideQuestion({
      cfg: {} as never,
      agentDir: "/tmp/agent",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      question: "Quick pooled question?",
      sessionEntry: createSessionEntry({
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-5@anthropic:via:cliproxy:b1",
        poolId: "pool-client-b",
        poolAssignedBy: "operator",
      }),
      resolvedReasoningLevel: "off",
      opts: {},
      isNewSession: false,
    });

    expect(resolveSessionAuthProfileOverrideMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-client-b",
      }),
    );
    expect(getApiKeyForModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-client-b",
        allowedProfiles: ["anthropic:via:cliproxy:b1"],
      }),
    );
  });
});
