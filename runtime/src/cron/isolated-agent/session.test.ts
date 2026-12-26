import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

vi.mock("../../config/sessions.js", () => ({
  CURRENT_PLAYER_ONE_SESSION_VERSION: 1,
  loadSessionStore: vi.fn(),
  getSessionEntry: vi.fn(),
  resolveStorePath: vi.fn().mockReturnValue("/tmp/test-store.json"),
  evaluateSessionFreshness: vi.fn().mockReturnValue({ fresh: true }),
  resolveSessionResetPolicy: vi.fn().mockReturnValue({ mode: "idle", idleMinutes: 60 }),
  resetSessionConversationAccounting: vi.fn((entry) => ({
    ...entry,
    fastMode: undefined,
    fastModeCostShown: undefined,
    inputTokens: undefined,
    outputTokens: undefined,
    lastCallOutputTokens: undefined,
    totalTokens: undefined,
    totalTokensFresh: false,
    cacheRead: undefined,
    cacheWrite: undefined,
    estimatedCostUsd: undefined,
    contextTokens: undefined,
    compactionCount: 0,
    memoryReminderNextAt: undefined,
    memoryReminderReplyCount: undefined,
  })),
}));

vi.mock("../../agents/bootstrap-cache.js", () => ({
  clearBootstrapSnapshot: vi.fn(),
  clearBootstrapSnapshotOnSessionRollover: vi.fn(({ sessionKey, previousSessionId }) => {
    if (sessionKey && previousSessionId) {
      clearBootstrapSnapshot(sessionKey);
    }
  }),
}));

import { clearBootstrapSnapshot } from "../../agents/bootstrap-cache.js";
import { getSessionEntry, loadSessionStore, evaluateSessionFreshness } from "../../config/sessions.js";
import { resolveCronSession } from "./session.js";

const NOW_MS = 1_737_600_000_000;

type SessionStore = ReturnType<typeof loadSessionStore>;
type SessionStoreEntry = SessionStore[string];
type MockSessionStoreEntry = Partial<SessionStoreEntry>;

function resolveWithStoredEntry(params?: {
  sessionKey?: string;
  entry?: MockSessionStoreEntry;
  forceNew?: boolean;
  fresh?: boolean;
}) {
  const sessionKey = params?.sessionKey ?? "webhook:stable-key";
  // resolveCronSession now point-queries the single entry via getSessionEntry
  // instead of loading the whole store and indexing by key.
  vi.mocked(getSessionEntry).mockReturnValue(params?.entry as SessionStoreEntry | undefined);
  vi.mocked(evaluateSessionFreshness).mockReturnValue({ fresh: params?.fresh ?? true });

  return resolveCronSession({
    cfg: {} as PlayerOneConfig,
    sessionKey,
    agentId: "main",
    nowMs: NOW_MS,
    forceNew: params?.forceNew,
  });
}

describe("resolveCronSession", () => {
  beforeEach(() => {
    vi.mocked(clearBootstrapSnapshot).mockReset();
  });

  it("preserves modelOverride and providerOverride from existing session entry", () => {
    const result = resolveWithStoredEntry({
      sessionKey: "agent:main:cron:test-job",
      entry: {
        sessionId: "old-session-id",
        updatedAt: 1000,
        modelOverride: "deepseek-v3-4bit-mlx",
        providerOverride: "inferencer",
        thinkingLevel: "high",
        model: "kimi-code",
      },
    });

    expect(result.sessionEntry.modelOverride).toBe("deepseek-v3-4bit-mlx");
    expect(result.sessionEntry.providerOverride).toBe("inferencer");
    expect(result.sessionEntry.thinkingLevel).toBe("high");
    // The model field (last-used model) should also be preserved
    expect(result.sessionEntry.model).toBe("kimi-code");
  });

  it("keeps the fast mode of an isolated job, which starts over on every run", () => {
    const fast = { fastMode: true, fastModeCostShown: true as const };
    const { isNewSession, sessionEntry } = resolveWithStoredEntry({
      sessionKey: "agent:main:cron:fast-job",
      entry: { sessionId: "old-session-id", updatedAt: 1000, ...fast },
      forceNew: true,
    });
    expect(isNewSession).toBe(true);
    expect(sessionEntry).toMatchObject(fast);
  });

  it("handles missing modelOverride gracefully", () => {
    const result = resolveWithStoredEntry({
      sessionKey: "agent:main:cron:test-job",
      entry: {
        sessionId: "old-session-id",
        updatedAt: 1000,
        model: "claude-opus-4-5",
      },
    });

    expect(result.sessionEntry.modelOverride).toBeUndefined();
    expect(result.sessionEntry.providerOverride).toBeUndefined();
  });

  it("handles no existing session entry", () => {
    const result = resolveWithStoredEntry({
      sessionKey: "agent:main:cron:new-job",
    });

    expect(result.sessionEntry.modelOverride).toBeUndefined();
    expect(result.sessionEntry.providerOverride).toBeUndefined();
    expect(result.sessionEntry.model).toBeUndefined();
    expect(result.isNewSession).toBe(true);
    expect(result.sessionEntry.playerOneSessionVersion).toBe(1);
  });

  // New tests for session reuse behavior (#18027)
  describe("session reuse for webhooks/cron", () => {
    it("reuses existing sessionId when session is fresh", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "existing-session-id-123",
          updatedAt: NOW_MS - 1000,
          systemSent: true,
        },
        fresh: true,
      });

      expect(result.sessionEntry.sessionId).toBe("existing-session-id-123");
      expect(result.isNewSession).toBe(false);
      expect(result.sessionEntry.playerOneSessionVersion).toBeUndefined();
      expect(result.systemSent).toBe(true);
      expect(clearBootstrapSnapshot).not.toHaveBeenCalled();
    });

    it("creates new sessionId when session is stale", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "old-session-id",
          sessionFile: "old-session-id.jsonl",
          updatedAt: NOW_MS - 86_400_000, // 1 day ago
          systemSent: true,
          modelOverride: "gpt-4.1-mini",
          providerOverride: "openai",
          sendPolicy: "allow",
          totalTokens: 40_000,
          totalTokensFresh: true,
          inputTokens: 42_000,
          outputTokens: 2_000,
          lastCallOutputTokens: 500,
          cacheRead: 20_000,
          cacheWrite: 1_000,
          estimatedCostUsd: 1.5,
          contextTokens: 64_000,
          compactionCount: 3,
        },
        fresh: false,
      });

      expect(result.sessionEntry.sessionId).not.toBe("old-session-id");
      expect(result.isNewSession).toBe(true);
      expect(result.sessionEntry.playerOneSessionVersion).toBe(1);
      expect(result.systemSent).toBe(false);
      expect(result.sessionEntry.modelOverride).toBe("gpt-4.1-mini");
      expect(result.sessionEntry.providerOverride).toBe("openai");
      expect(result.sessionEntry.sendPolicy).toBe("allow");
      expect(result.sessionEntry.totalTokens).toBeUndefined();
      expect(result.sessionEntry.totalTokensFresh).toBe(false);
      expect(result.sessionEntry.inputTokens).toBeUndefined();
      expect(result.sessionEntry.outputTokens).toBeUndefined();
      expect(result.sessionEntry.lastCallOutputTokens).toBeUndefined();
      expect(result.sessionEntry.cacheRead).toBeUndefined();
      expect(result.sessionEntry.cacheWrite).toBeUndefined();
      expect(result.sessionEntry.estimatedCostUsd).toBeUndefined();
      expect(result.sessionEntry.contextTokens).toBeUndefined();
      expect(result.sessionEntry.compactionCount).toBe(0);
      expect(result.sessionEntry.sessionFile).toBeUndefined();
      expect(clearBootstrapSnapshot).toHaveBeenCalledWith("webhook:stable-key");
    });

    it("creates new sessionId when forceNew is true", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "existing-session-id-456",
          updatedAt: NOW_MS - 1000,
          systemSent: true,
          modelOverride: "sonnet-4",
          providerOverride: "anthropic",
          totalTokens: 20_000,
          totalTokensFresh: true,
          lastCallOutputTokens: 500,
        },
        fresh: true,
        forceNew: true,
      });

      expect(result.sessionEntry.sessionId).not.toBe("existing-session-id-456");
      expect(result.isNewSession).toBe(true);
      expect(result.systemSent).toBe(false);
      expect(result.sessionEntry.modelOverride).toBe("sonnet-4");
      expect(result.sessionEntry.providerOverride).toBe("anthropic");
      expect(result.sessionEntry.totalTokens).toBeUndefined();
      expect(result.sessionEntry.totalTokensFresh).toBe(false);
      expect(result.sessionEntry.lastCallOutputTokens).toBeUndefined();
      expect(clearBootstrapSnapshot).toHaveBeenCalledWith("webhook:stable-key");
    });

    it("clears delivery routing metadata and deliveryContext when forceNew is true", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "existing-session-id-789",
          updatedAt: NOW_MS - 1000,
          systemSent: true,
          lastChannel: "slack" as never,
          lastTo: "channel:C0XXXXXXXXX",
          lastAccountId: "acct-123",
          lastThreadId: "1737500000.123456",
          deliveryContext: {
            channel: "slack",
            to: "channel:C0XXXXXXXXX",
            threadId: "1737500000.123456",
          },
          modelOverride: "gpt-5.2",
        },
        fresh: true,
        forceNew: true,
      });

      expect(result.isNewSession).toBe(true);
      // Delivery routing state must be cleared to prevent thread leaking.
      // deliveryContext must also be cleared because normalizeSessionEntryDelivery
      // repopulates lastThreadId from deliveryContext.threadId on store writes.
      expect(result.sessionEntry.lastChannel).toBeUndefined();
      expect(result.sessionEntry.lastTo).toBeUndefined();
      expect(result.sessionEntry.lastAccountId).toBeUndefined();
      expect(result.sessionEntry.lastThreadId).toBeUndefined();
      expect(result.sessionEntry.deliveryContext).toBeUndefined();
      // Per-session overrides must be preserved
      expect(result.sessionEntry.modelOverride).toBe("gpt-5.2");
    });

    it("clears delivery routing metadata when session is stale", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "old-session-id",
          updatedAt: NOW_MS - 86_400_000,
          lastChannel: "slack" as never,
          lastTo: "channel:C0XXXXXXXXX",
          lastThreadId: "1737500000.999999",
          deliveryContext: {
            channel: "slack",
            to: "channel:C0XXXXXXXXX",
            threadId: "1737500000.999999",
          },
        },
        fresh: false,
      });

      expect(result.isNewSession).toBe(true);
      expect(result.sessionEntry.lastChannel).toBeUndefined();
      expect(result.sessionEntry.lastTo).toBeUndefined();
      expect(result.sessionEntry.lastAccountId).toBeUndefined();
      expect(result.sessionEntry.lastThreadId).toBeUndefined();
      expect(result.sessionEntry.deliveryContext).toBeUndefined();
    });

    it("preserves delivery routing metadata when reusing fresh session", () => {
      const result = resolveWithStoredEntry({
        entry: {
          sessionId: "existing-session-id-101",
          updatedAt: NOW_MS - 1000,
          systemSent: true,
          lastChannel: "slack" as never,
          lastTo: "channel:C0XXXXXXXXX",
          lastThreadId: "1737500000.123456",
          deliveryContext: {
            channel: "slack",
            to: "channel:C0XXXXXXXXX",
            threadId: "1737500000.123456",
          },
        },
        fresh: true,
      });

      expect(result.isNewSession).toBe(false);
      expect(result.sessionEntry.lastChannel).toBe("slack");
      expect(result.sessionEntry.lastTo).toBe("channel:C0XXXXXXXXX");
      expect(result.sessionEntry.lastThreadId).toBe("1737500000.123456");
      expect(result.sessionEntry.deliveryContext).toEqual({
        channel: "slack",
        to: "channel:C0XXXXXXXXX",
        threadId: "1737500000.123456",
      });
    });

    it("creates new sessionId when entry exists but has no sessionId", () => {
      const result = resolveWithStoredEntry({
        entry: {
          updatedAt: NOW_MS - 1000,
          modelOverride: "some-model",
        },
      });

      expect(result.sessionEntry.sessionId).toBeDefined();
      expect(result.isNewSession).toBe(true);
      // Should still preserve other fields from entry
      expect(result.sessionEntry.modelOverride).toBe("some-model");
    });

    it("stamps messageOrigin='hook' and producer hookSourceId on hook:* ingress rows only, preserves more-outside origin, clears stale hookSourceId, and never stamps non-hook chats (D2)", () => {
      const first = resolveCronSession({
        cfg: {},
        sessionKey: "agent:local-lead:hook:ingress",
        nowMs: NOW_MS,
        agentId: "local-lead",
        forceNew: true,
        messageOrigin: "hook",
        hookSourceId: "webhook:whk_4ee1697683f520874409db9f",
      });
      expect(first.sessionEntry.messageOrigin).toBe("hook");
      expect(first.sessionEntry.hookSourceId).toBe("webhook:whk_4ee1697683f520874409db9f");

      // Subsequent unnamed hook run on the same ingress row must clear the prior trusted hookSourceId.
      vi.mocked(getSessionEntry).mockReturnValueOnce(first.sessionEntry);
      const unnamed = resolveCronSession({
        cfg: {},
        sessionKey: "agent:local-lead:hook:ingress",
        nowMs: NOW_MS + 1000,
        agentId: "local-lead",
        forceNew: true,
        messageOrigin: "hook",
      });
      expect(unnamed.sessionEntry.messageOrigin).toBe("hook");
      expect(unnamed.sessionEntry.hookSourceId).toBeUndefined();

      // A row already stamped with a more-outside origin ("contact") is never widened to "hook".
      vi.mocked(getSessionEntry).mockReturnValueOnce({
        sessionId: "existing-contact-row",
        updatedAt: NOW_MS,
        messageOrigin: "contact",
      });
      const moreOutside = resolveCronSession({
        cfg: {},
        sessionKey: "agent:local-lead:hook:ingress",
        nowMs: NOW_MS + 2000,
        agentId: "local-lead",
        forceNew: true,
        messageOrigin: "hook",
        hookSourceId: "webhook:whk_4ee1697683f520874409db9f",
      });
      expect(moreOutside.sessionEntry.messageOrigin).toBe("contact");

      // D2: a hook routed into a non-hook key (e.g. a mapping with sessionKey="main" -> agent:main:main)
      // must NEVER permanently stamp messageOrigin="hook" or hookSourceId onto the operator's chat row.
      vi.mocked(getSessionEntry).mockReturnValueOnce({
        sessionId: "main-operator-session",
        updatedAt: NOW_MS,
        ownerAuthority: true,
      });
      const routedToMain = resolveCronSession({
        cfg: {},
        sessionKey: "agent:main:main",
        nowMs: NOW_MS + 3000,
        agentId: "main",
        forceNew: false,
        messageOrigin: "hook",
        hookSourceId: "mapping:grafana-alerts",
      });
      expect(routedToMain.sessionEntry.messageOrigin).toBeUndefined();
      expect(routedToMain.sessionEntry.hookSourceId).toBeUndefined();
      expect(routedToMain.sessionEntry.ownerAuthority).toBe(true);
    });
  });
});
