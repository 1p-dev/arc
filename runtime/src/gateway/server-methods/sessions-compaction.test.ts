import { beforeEach, describe, expect, it, vi } from "vitest";
import { basePromptTokensOn } from "../../agents/compaction-base-prompt.js";
import { compactionThresholdTokens } from "../../agents/compaction-threshold.js";
import { resolveCompactionCharsPerToken } from "../../agents/compaction.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RespondFn } from "./types.js";

/**
 * `sessions.compaction.get` is the chat settings modal's read of a session's
 * compaction settings. The sums are compaction-settings-read.test.ts's; here,
 * what the method takes, and that it reads the model, the measured base and
 * the last request from the configuration and the session's row.
 */

const loadSessionEntry = vi.hoisted(() => vi.fn());
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry,
}));

const { sessionsCompactionHandlers } = await import("./sessions-compaction.js");
const { installIdleCompactionTimer } = await import("../idle-compaction-running.js");

const SESSION_KEY = "agent:main:chat:one";
const HOUR_MS = 60 * 60_000;

function configWith(params?: Record<string, unknown>): PlayerOneConfig {
  return {
    models: {
      providers: {
        "test-provider": {
          baseUrl: "https://models.invalid/v1",
          api: "openai-completions",
          models: [
            {
              id: "small-model",
              name: "Small",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 100_000,
              maxTokens: 8_192,
            },
          ],
        },
      },
    },
    // The configuration's own default mode, which loadConfig applies.
    agents: {
      defaults: {
        compaction: { mode: "safeguard" },
        ...(params ? { models: { "anthropic/claude-test": { params } } } : {}),
      },
    },
  } as PlayerOneConfig;
}

const ENTRY = {
  sessionId: "session-1",
  updatedAt: 1,
  modelProvider: "test-provider",
  model: "small-model",
  measuredBasePrompt: { tokens: 30_000, provider: "test-provider", model: "small-model" },
  lastTurn: {
    sessionId: "session-1",
    // The operator's own turn in the web chat, which is what has idle on by default.
    turn: {
      sessionId: "session-1",
      sessionFile: "/sessions/session-1.jsonl",
      workspaceDir: "/workspace",
      trigger: "user",
      senderIsOwner: true,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
    },
    request: {
      startedAt: 1_700_000_000_000,
      provider: "anthropic",
      model: "claude-test",
      api: "anthropic-messages",
      promptTokens: 60_000,
    },
  },
} as unknown as SessionEntry;

function sessionWith(cfg: PlayerOneConfig, entry: SessionEntry | undefined) {
  loadSessionEntry.mockReturnValue({
    cfg,
    storePath: "/sessions/sessions.json",
    store: {},
    entry,
    canonicalKey: SESSION_KEY,
    legacyKey: undefined,
  });
}

function call(params: Record<string, unknown>) {
  const respond = vi.fn();
  void sessionsCompactionHandlers["sessions.compaction.get"]({
    params,
    respond: respond as unknown as RespondFn,
    req: { id: "sessions-compaction-test" } as never,
    client: null,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  return respond;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionWith(configWith(), ENTRY);
});

describe("sessions.compaction.get", () => {
  it("refuses a request without a key, or with a field it does not take", () => {
    for (const params of [{}, { key: " " }, { key: SESSION_KEY, sessionKey: SESSION_KEY }]) {
      expect(call(params)).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    }
    expect(loadSessionEntry).not.toHaveBeenCalled();
  });

  it("reads the session's model, its measured base and its output limit from the configuration and the row", () => {
    const respond = call({ key: SESSION_KEY });
    expect(respond).toHaveBeenCalledWith(true, expect.anything());
    const answer = respond.mock.calls[0]?.[1];
    expect(answer).toMatchObject({
      ok: true,
      key: SESSION_KEY,
      sessionId: "session-1",
      applies: true,
    });
    expect(answer.onModel).toMatchObject({
      provider: "test-provider",
      model: "small-model",
      contextWindowTokens: 100_000,
      maxOutputTokens: 8_192,
      basePromptTokens: 30_000,
      basePromptMeasured: true,
      // 95% of the room above the measured base.
      trigger: { requestedTokens: 96_500, effectiveTokens: 96_500 },
      // An 8,192-token output limit asks for half of it, as Ollama's default does.
      summary: { targetTokens: 4_096, replyRoomTokens: 8_192, cappedByOutputLimit: true },
      // 30%, idle's default, of the same room.
      idleThresholdTokens: 51_000,
    });
  });

  it("judges idle on the last request's route, whose cache is five minutes unless it asks for an hour", () => {
    const short = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    expect(short.idle).toMatchObject({
      applies: false,
      reason: "cache_too_short",
      route: {
        provider: "anthropic",
        model: "claude-test",
        api: "anthropic-messages",
        source: "last_request",
      },
      cacheLifetime: 5 * 60_000,
      lastRequest: {
        startedAt: 1_700_000_000_000,
        provider: "anthropic",
        model: "claude-test",
        promptTokens: 60_000,
      },
    });
    expect(short.idle.nextCheck).toBeUndefined();
    expect(short.idle.lastCheck).toBeUndefined();

    sessionWith(configWith({ cacheRetention: "long" }), ENTRY);
    const long = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    expect(long.idle).toMatchObject({ applies: true, cacheLifetime: HOUR_MS });
  });

  it("takes the model's API when the stored last request names none", () => {
    const lastTurn = ENTRY.lastTurn!;
    sessionWith(configWith(), {
      ...ENTRY,
      lastTurn: { ...lastTurn, request: { ...lastTurn.request, api: undefined } },
    });
    const answer = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    expect(answer.idle).toMatchObject({
      route: { provider: "anthropic", model: "claude-test", api: "anthropic-messages", source: "last_request" },
      cacheLifetime: 5 * 60_000,
    });
  });

  it("falls back to the current model's route when the row holds no last request", () => {
    sessionWith(configWith(), { ...ENTRY, lastTurn: undefined });
    const answer = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    expect(answer.idle).toMatchObject({
      applies: false,
      // With no last turn nothing shows the chat is the operator's, so idle is off by default.
      reason: "chat_kind",
      route: {
        provider: "test-provider",
        model: "small-model",
        api: "openai-completions",
        source: "current_model",
      },
    });
    expect(answer.idle.lastRequest).toBeUndefined();
  });

  it("answers with the defaults for a session that has no row yet", () => {
    sessionWith(configWith(), undefined);
    const answer = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    expect(answer.ok).toBe(true);
    expect(answer.sessionId).toBeUndefined();
    expect(answer.stored).toBeUndefined();
    expect(answer.effective.trigger).toEqual({ percent: 95 });
  });

  it("gives idle's threshold on the last request's window and base, where it was measured and idle compacts", () => {
    const cfg = configWith();
    const claudeRow = {
      id: "claude-test",
      name: "Claude test",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 50_000,
      maxTokens: 8_192,
    };
    const withClaude = {
      ...cfg,
      models: {
        providers: {
          ...cfg.models?.providers,
          anthropic: { baseUrl: "https://models.invalid", api: "anthropic-messages", models: [claudeRow] },
        },
      },
    } as PlayerOneConfig;
    sessionWith(withClaude, ENTRY);
    const answer = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
    const base = basePromptTokensOn(
      { tokens: 30_000, provider: "test-provider", model: "small-model" },
      { provider: "anthropic", id: "claude-test" },
      resolveCompactionCharsPerToken,
    );
    expect(answer.idle.thresholdTokens).toBe(
      compactionThresholdTokens({ percent: 30, contextWindowTokens: 50_000, basePromptTokens: base }), // secret-scan-ok -- token count
    );
    // The current model's own figure is unchanged.
    expect(answer.onModel.idleThresholdTokens).toBe(51_000);
  });

  it("shows the idle timer's next and last check of the session", () => {
    const checks = {
      nextCheck: { at: 1_700_003_240_000, lastRequestStartedAt: 1_700_000_000_000 },
      lastCheck: { at: 1_699_990_000_000, outcome: "skipped" as const, reason: "compacted_since" },
    };
    const uninstall = installIdleCompactionTimer({
      observer: { turnQueued: () => {}, turnEnded: () => {} },
      arm: () => ({ arm: false, reason: "off" }),
      cancel: () => {},
      rearmAll: async () => ({ scanned: 0, armed: 0, due: 0, cold: 0 }),
      checks: (key) => (key === SESSION_KEY ? checks : {}),
      failures: () => [],
      settled: async () => {},
      stop: () => {},
    });
    try {
      const answer = call({ key: SESSION_KEY }).mock.calls[0]?.[1];
      expect(answer.idle).toMatchObject({ ...checks, route: { source: "last_request" } });
    } finally {
      uninstall();
    }
    expect(call({ key: SESSION_KEY }).mock.calls[0]?.[1].idle.nextCheck).toBeUndefined();
  });
});
