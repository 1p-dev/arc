import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hasExternalUserProvenance: vi.fn((message: { role?: unknown; provenance?: { kind?: unknown } }) =>
    message.role === "user" && message.provenance?.kind === "external_user"),
  sessionIndexAddTokens: vi.fn(),
  sessionIndexGetUsage: vi.fn(),
  sessionIndexOnCompaction: vi.fn(),
  sessionIndexOnEnd: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexSetModelProvider: vi.fn(),
  sessionIndexSetTitle: vi.fn(),
  invalidateContextUsageCache: vi.fn(),
  loadSessionMeta: vi.fn(),
}));

vi.mock("../../plugin/src/session-index.js", () => ({
  SESSION_USAGE_SCHEMA_VERSION: 1,
  hasExternalUserProvenance: mocks.hasExternalUserProvenance,
  sessionIndexAddTokens: mocks.sessionIndexAddTokens, // secret-scan-ok -- mocked usage counter
  sessionIndexGetUsage: mocks.sessionIndexGetUsage,
  sessionIndexOnCompaction: mocks.sessionIndexOnCompaction,
  sessionIndexOnEnd: mocks.sessionIndexOnEnd,
  sessionIndexOnMessage: mocks.sessionIndexOnMessage,
  sessionIndexOnStart: mocks.sessionIndexOnStart,
  sessionIndexSetModelProvider: mocks.sessionIndexSetModelProvider,
  sessionIndexSetTitle: mocks.sessionIndexSetTitle,
}));

vi.mock("../../plugin/src/tools/context-usage.js", () => ({
  invalidateContextUsageCache: mocks.invalidateContextUsageCache,
}));

vi.mock("../../plugin/src/tools/debug-utils.js", () => ({
  loadSessionMeta: mocks.loadSessionMeta,
}));

vi.mock("../../plugin/src/surface-presence.js", () => ({
  hasDynamicSurface: vi.fn(() => false),
}));

vi.mock("../../plugin/src/events/publishers.js", () => ({
  emitChatCompactionEnd: vi.fn(),
  emitChatCompactionStart: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

vi.mock("../../plugin/src/runtime/dispatcher.js", () => ({
  autoTouchForSession: vi.fn(),
}));

import { installSessionIndexHooks } from "../../plugin/src/hooks/session-index-hooks.js";

type HookHandler = (event: Record<string, any>, ctx: Record<string, any>) => unknown;

function installHooks(): Record<string, HookHandler> {
  const handlers: Record<string, HookHandler> = {};
  installSessionIndexHooks({
    on: vi.fn((name: string, handler: HookHandler) => {
      handlers[name] = handler;
    }),
    logger: { warn: vi.fn() },
  } as never);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessionIndexGetUsage.mockReturnValue({
    sessionId: "current-session",
    usageSchemaVersion: 1,
  });
});

describe("session-index usage hooks", () => {
  it("indexes engagement only for typed external-user messages", () => {
    const handlers = installHooks();
    const context = { sessionKey: "agent:general:subagent:job-1", agentId: "general" };

    handlers.before_message_write(
      {
        message: {
          role: "user",
          content: [{ type: "text", text: "A real operator message" }],
          provenance: { kind: "external_user", sourceChannel: "webchat" },
        },
      },
      context,
    );
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: context.sessionKey,
        role: "user",
        externalUser: true,
      }),
    );

    handlers.before_message_write(
      {
        message: {
          role: "user",
          content: [{ type: "text", text: "[Team Chat Message]: worker kickoff" }],
          provenance: { kind: "inter_session" },
        },
      },
      context,
    );
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: context.sessionKey,
        role: "user",
        externalUser: false,
      }),
    );
  });

  it("uses a spawned subagent's label instead of its synthetic task envelope", () => {
    const handlers = installHooks();
    mocks.sessionIndexSetTitle.mockReturnValue(true);

    handlers.subagent_spawned(
      {
        childSessionKey: "agent:bay:subagent:job-1-run-1",
        agentId: "bay",
        label: "  Customer instance evidence  ",
      },
      {},
    );

    expect(mocks.sessionIndexSetTitle).toHaveBeenCalledWith(
      "agent:bay:subagent:job-1-run-1",
      "Customer instance evidence",
      "system",
    );
  });

  it("passes the explicit Easy session version and invalidates cached usage", () => {
    const handlers = installHooks();

    handlers.session_start(
      { sessionId: "session-1", easySessionVersion: 1 },
      { sessionKey: "agent:main:aa:versioned", agentId: "main" },
    );

    expect(mocks.sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:versioned",
      sessionId: "session-1",
      agentId: "main",
      easySessionVersion: 1,
    });
    expect(mocks.invalidateContextUsageCache).toHaveBeenCalledWith("agent:main:aa:versioned");
  });

  it("maps aggregate reply usage without reading SessionStore for an indexed v1 session", async () => {
    const handlers = installHooks();

    await handlers.llm_output(
      {
        sessionId: "current-session",
        usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 10 },
        lastCallPromptTokens: 1_010,
      },
      { sessionKey: "agent:main:aa:usage", sessionId: "current-session" },
    );

    expect(mocks.sessionIndexAddTokens).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:usage",
      sessionId: "current-session",
      input: 100,
      output: 20,
      cacheRead: 900,
      cacheWrite: 10,
      lastTurnPromptTokens: 1_010,
    });
    expect(mocks.invalidateContextUsageCache).toHaveBeenCalledWith("agent:main:aa:usage");
    expect(mocks.loadSessionMeta).not.toHaveBeenCalled();
  });

  it("ignores an output event whose session id disagrees with the hook context", async () => {
    const handlers = installHooks();

    await handlers.llm_output(
      {
        sessionId: "stale-session",
        usage: { input: 100, output: 20 },
      },
      { sessionKey: "agent:main:aa:usage", sessionId: "current-session" },
    );

    expect(mocks.sessionIndexAddTokens).not.toHaveBeenCalled();
    expect(mocks.invalidateContextUsageCache).not.toHaveBeenCalled();
  });

  it("self-heals a missing usage row from authoritative v1 session metadata", async () => {
    const handlers = installHooks();
    mocks.sessionIndexGetUsage.mockReturnValue(null);
    mocks.loadSessionMeta.mockResolvedValue({
      sessionId: "current-session",
      easySessionVersion: 1,
    });

    await handlers.llm_output(
      {
        sessionId: "current-session",
        usage: { input: 100, output: 20, cacheRead: 900 },
      },
      {
        sessionKey: "agent:main:aa:self-heal",
        sessionId: "current-session",
        agentId: "main",
      },
    );

    expect(mocks.loadSessionMeta).toHaveBeenCalledWith("agent:main:aa:self-heal");
    expect(mocks.sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:self-heal",
      sessionId: "current-session",
      agentId: "main",
      easySessionVersion: 1,
    });
    expect(mocks.sessionIndexAddTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:self-heal",
        sessionId: "current-session",
      }),
    );
  });

  it("replaces an old indexed generation from authoritative v1 metadata", async () => {
    const handlers = installHooks();
    mocks.sessionIndexGetUsage.mockReturnValue({
      sessionId: "old-session",
      usageSchemaVersion: 1,
    });
    mocks.loadSessionMeta.mockResolvedValue({
      sessionId: "current-session",
      easySessionVersion: 1,
    });

    await handlers.llm_output(
      {
        sessionId: "current-session",
        usage: { input: 10, output: 2 },
      },
      {
        sessionKey: "agent:main:aa:old-index",
        sessionId: "current-session",
        agentId: "main",
      },
    );

    expect(mocks.sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:old-index",
      sessionId: "current-session",
      agentId: "main",
      easySessionVersion: 1,
    });
    expect(mocks.sessionIndexAddTokens).toHaveBeenCalled();
  });

  it("memoises an authoritative legacy session instead of re-reading SessionStore", async () => {
    const handlers = installHooks();
    mocks.sessionIndexGetUsage.mockReturnValue({
      sessionId: "legacy-session",
      usageSchemaVersion: 0,
    });
    mocks.loadSessionMeta.mockResolvedValue({
      sessionId: "legacy-session",
    });
    const event = {
      sessionId: "legacy-session",
      usage: { input: 10, output: 2 },
    };
    const context = {
      sessionKey: "agent:main:aa:legacy-memo",
      sessionId: "legacy-session",
      agentId: "main",
    };

    await handlers.llm_output(event, context);
    await handlers.llm_output(event, context);

    expect(mocks.loadSessionMeta).toHaveBeenCalledTimes(1);
    expect(mocks.sessionIndexOnStart).not.toHaveBeenCalled();
    expect(mocks.sessionIndexAddTokens).toHaveBeenCalledTimes(2);
  });

  it("resets and invalidates the compaction segment without requiring tokenCount", () => {
    const handlers = installHooks();

    handlers.after_compaction({}, { sessionKey: "agent:main:aa:compacted" });

    expect(mocks.sessionIndexOnCompaction).toHaveBeenCalledWith(
      "agent:main:aa:compacted",
      undefined,
    );
    expect(mocks.invalidateContextUsageCache).toHaveBeenCalledWith("agent:main:aa:compacted");
  });
});
