import { beforeEach, describe, expect, it, vi } from "vitest";
// Type-only, so it is erased before vi.hoisted lifts the factory above the
// imports: the two title doubles stand for functions that answer
// SessionTitleWriteResult, whose `current` is a record OR null. Inferred from
// the default implementation alone it was `null`, and a case that set a real
// title was assigning a record to `null`.
import type { SessionTitleWriteResult } from "../../runtime/src/sessions/session-title-authority.js";

const mocks = vi.hoisted(() => ({
  sessionIndexAddTokens: vi.fn(),
  sessionIndexGetUsage: vi.fn(),
  sessionIndexOnCompaction: vi.fn(),
  sessionIndexOnEnd: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexSetModelProvider: vi.fn(),
  setAuthoritativeSessionTitle: vi.fn(async (): Promise<SessionTitleWriteResult> => ({
    state: "changed",
    current: null,
  })),
  reconcileAuthoritativeSessionTitle: vi.fn(async (): Promise<SessionTitleWriteResult> => ({
    state: "unchanged",
    current: null,
  })),
  recordSessionCompactionPolicy: vi.fn(),
  invalidateContextUsageCache: vi.fn(),
  loadSessionMeta: vi.fn(),
  loadSessionMetaPoint: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("../../runtime/src/chat-catalog/session-index.js", () => ({
  SESSION_USAGE_SCHEMA_VERSION: 1,
  sessionIndexAddTokens: mocks.sessionIndexAddTokens, // secret-scan-ok -- mocked usage counter
  sessionIndexGetUsage: mocks.sessionIndexGetUsage,
  sessionIndexOnCompaction: mocks.sessionIndexOnCompaction,
  sessionIndexOnEnd: mocks.sessionIndexOnEnd,
  sessionIndexOnMessage: mocks.sessionIndexOnMessage,
  sessionIndexOnStart: mocks.sessionIndexOnStart,
  sessionIndexSetModelProvider: mocks.sessionIndexSetModelProvider,
}));

vi.mock("../../runtime/src/sessions/session-title-authority.js", () => ({
  setAuthoritativeSessionTitle: mocks.setAuthoritativeSessionTitle,
  reconcileAuthoritativeSessionTitle: mocks.reconcileAuthoritativeSessionTitle,
}));

vi.mock("../../runtime/src/sessions/context-usage.js", () => ({
  recordSessionCompactionPolicy: mocks.recordSessionCompactionPolicy,
}));

vi.mock("../../runtime/src/agents/tools/sessions/context-usage.js", () => ({
  invalidateContextUsageCache: mocks.invalidateContextUsageCache,
}));

vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: mocks.loadSessionMeta,
  loadSessionMetaPoint: mocks.loadSessionMetaPoint,
}));

vi.mock("../../runtime/src/sessions/surface-presence.js", () => ({
  // A bare factory, not importOriginal: this seam's real module reaches the
  // runtime's system-entry writer and, through it, the channel extensions,
  // which the plugin test lane cannot resolve. So every export is named here
  // with an inert default and the cases below override what they need.
  attachSurface: vi.fn(),
  refreshSurface: vi.fn(),
  detachSurface: vi.fn(),
  getActiveSurfaces: vi.fn(() => []),
  hasDynamicSurface: vi.fn(() => false),
  hasReadingSurface: vi.fn(() => false),
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: vi.fn(() => undefined),
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "sidekick", "forge"]),
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitChatCompactionEnd: vi.fn(),
  emitChatCompactionStart: vi.fn(),
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

import { installSessionIndexHooks } from "../../runtime/src/sessions/session-index-hooks.js";

type HookHandler = (event: Record<string, any>, ctx: Record<string, any>) => unknown;

function installHooks(): Record<string, HookHandler> {
  const handlers: Record<string, HookHandler> = {};
  installSessionIndexHooks({
    on: vi.fn((name: string, handler: HookHandler) => {
      handlers[name] = handler;
    }),
    logger: { warn: mocks.loggerWarn },
  } as never);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessionIndexGetUsage.mockReturnValue({
    sessionId: "current-session",
    usageSchemaVersion: 1,
  });
  mocks.loadSessionMetaPoint.mockReturnValue({ sessionId: "session-1" });
});

describe("session-index usage hooks", () => {
  it("uses a spawned subagent's label instead of its synthetic task envelope", async () => {
    const handlers = installHooks();

    await handlers.subagent_spawned(
      {
        childSessionKey: "agent:bay:subagent:job-1-run-1",
        agentId: "bay",
        label: "  Customer instance evidence  ",
      },
      {},
    );

    expect(mocks.setAuthoritativeSessionTitle).toHaveBeenCalledWith({
      sessionKey: "agent:bay:subagent:job-1-run-1",
      agentId: "bay",
      title: "Customer instance evidence",
      source: "system",
    });
  });

  it("passes the explicit Player One session version and invalidates cached usage", async () => {
    const handlers = installHooks();

    await handlers.session_start(
      { sessionId: "session-1", playerOneSessionVersion: 1 },
      { sessionKey: "agent:main:aa:versioned", agentId: "main" },
    );

    expect(mocks.sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:versioned",
      sessionId: "session-1",
      agentId: "main",
      playerOneSessionVersion: 1,
      lineage: { leadKey: null, rootKey: "agent:main:aa:versioned", depth: 0, isHelper: false },
      harnessMode: null,
    });
    expect(mocks.invalidateContextUsageCache).toHaveBeenCalledWith("agent:main:aa:versioned");
  });

  it("imports a pristine cache-only seed before considering a derived start title", async () => {
    const handlers = installHooks();
    mocks.sessionIndexOnStart.mockReturnValue("Telegram: 123");
    mocks.reconcileAuthoritativeSessionTitle.mockResolvedValue({
      state: "changed",
      current: {
        title: "New Agent",
        titleSource: "system",
        titleUpdatedAt: "2026-08-02T10:00:00.000Z",
      },
    });

    await handlers.session_start(
      { sessionId: "session-1", playerOneSessionVersion: 1 },
      { sessionKey: "agent:main:telegram:123", agentId: "main" },
    );

    expect(mocks.reconcileAuthoritativeSessionTitle).toHaveBeenCalledWith(
      "agent:main:telegram:123",
      "main",
    );
    expect(mocks.setAuthoritativeSessionTitle).not.toHaveBeenCalled();
  });

  it("ignores a delayed session_start for a replaced runtime generation", async () => {
    const handlers = installHooks();
    mocks.loadSessionMetaPoint.mockReturnValue({ sessionId: "session-2" });

    await handlers.session_start(
      { sessionId: "session-1", playerOneSessionVersion: 1 },
      { sessionKey: "agent:main:aa:reset", agentId: "main" },
    );

    expect(mocks.sessionIndexOnStart).not.toHaveBeenCalled();
    expect(mocks.invalidateContextUsageCache).not.toHaveBeenCalled();
  });

  it("maps aggregate reply usage without reading SessionStore for an indexed v1 session", async () => {
    const handlers = installHooks();

    await handlers.llm_output(
      {
        sessionId: "current-session",
        usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 10 },
        lastCallPromptTokens: 1_010,
        provider: "dev",
        model: "fake-32k",
        contextWindowTokens: 32_000,
        warningBoundaryTokens: 24_000,
        compactionTriggerTokens: 28_000,
        suppression: "openai_server",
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
    expect(mocks.recordSessionCompactionPolicy).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:usage",
      sessionId: "current-session",
      provider: "dev",
      model: "fake-32k",
      contextWindowTokens: 32_000,
      warningBoundaryTokens: 24_000,
      compactionTriggerTokens: 28_000,
      suppression: "openai_server",
    });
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
      playerOneSessionVersion: 1,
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
      playerOneSessionVersion: 1,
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
      playerOneSessionVersion: 1,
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
      playerOneSessionVersion: 1,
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

  it("keeps before_message_write synchronous and contains title write failures", async () => {
    const handlers = installHooks();
    mocks.sessionIndexOnMessage.mockReturnValueOnce({ titleCandidate: "A useful title", leadKey: null, rootKey: null });
    mocks.setAuthoritativeSessionTitle.mockRejectedValueOnce(new Error("title store unavailable"));

    const result = handlers.before_message_write(
      { message: { role: "user", content: "A useful title" } },
      { sessionKey: "agent:main:aa:sync-title", agentId: "main" },
    );

    expect(result).toBeUndefined();
    expect(mocks.sessionIndexOnMessage).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:sync-title",
      text: "A useful title",
      role: "user",
      agentId: "main",
      internal: false,
      unread: undefined,
    });
    expect(mocks.emitSessionIndexUpdated).toHaveBeenCalledWith("agent:main:aa:sync-title", {
      action: "message",
      agentId: "main",
      leadKey: null,
      rootKey: null,
    });
    await vi.waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        "session-index: before_message_write title update failed: Error: title store unavailable",
      );
    });
  });
});
