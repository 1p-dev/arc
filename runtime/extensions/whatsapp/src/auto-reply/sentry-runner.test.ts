import { beforeEach, describe, expect, it, vi } from "vitest";
import type { getReplyFromConfig } from "../../../../src/auto-reply/reply.js";
import { SENTRY_TOKEN } from "../../../../src/auto-reply/tokens.js";
import { redactIdentifier } from "../../../../src/logging/redact-identifier.js";
import type { sendMessageWhatsApp } from "../send.js";

const state = vi.hoisted(() => ({
  visibility: { showAlerts: true, showOk: true, useIndicator: false },
  store: {} as Record<string, { updatedAt?: number; sessionId?: string }>,
  snapshot: {
    key: "k",
    entry: { sessionId: "s1", updatedAt: 123 },
    fresh: false,
    resetPolicy: { mode: "none", atHour: null, idleMinutes: null },
    dailyResetAt: null as number | null,
    idleExpiresAt: null as number | null,
  },
  events: [] as unknown[],
  loggerInfoCalls: [] as unknown[][],
  loggerWarnCalls: [] as unknown[][],
  heartbeatInfoLogs: [] as string[],
  heartbeatWarnLogs: [] as string[],
}));

// The operator-zone rule answers Pacific/Auckland for the heartbeat's own
// session ("k") and nothing (UTC) for any other; the line names what it got.
vi.mock("player-one/plugin-sdk/agent-runtime", () => ({
  operatorTimeZoneForTurn: (turn: { sessionKey?: string }) =>
    turn.sessionKey === "k" ? "Pacific/Auckland" : undefined,
  appendCronStyleCurrentTimeLine: (body: string, _cfg: unknown, _nowMs: number, timeZone?: string) =>
    `${body}\nCurrent time: 2026-02-15T00:00:00Z (${timeZone ?? "no zone"})`,
}));

// Perf: this module otherwise pulls a large dependency graph that we don't need
// for these unit tests.
vi.mock("player-one/plugin-sdk/reply-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/reply-runtime")>();
  return {
    ...actual,
    getReplyFromConfig: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../src/channels/plugins/whatsapp-sentry.js", () => ({
  resolveWhatsAppSentryRecipients: () => [],
}));

// Session state is SQLite-backed and reached through the SessionStore point-write
// API, so the fake store has to be installed there rather than on the old
// whole-map readers/writers in src/config/sessions.js.
vi.mock("player-one/plugin-sdk/config-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/config-runtime")>();
  type FakeEntry = { updatedAt?: number; sessionId?: string };
  return {
    ...actual,
    loadConfig: () => ({ agents: { defaults: {} }, session: {} }),
    resolveStorePath: () => "/tmp/store.json",
    SessionStore: {
      ...actual.SessionStore,
      get: (_storePath: string, sessionKey: string) => state.store[sessionKey],
      update: async (
        _storePath: string,
        sessionKey: string,
        update: (entry: FakeEntry) => Promise<Partial<FakeEntry> | null>,
      ) => {
        const current = state.store[sessionKey] ?? {};
        const patch = await update(current as never);
        if (!patch) {
          return null;
        }
        state.store[sessionKey] = { ...current, ...patch };
        return state.store[sessionKey];
      },
      mutate: async (
        _storePath: string,
        sessionKey: string,
        mutate: (existing: FakeEntry | undefined) => FakeEntry | undefined,
      ) => {
        const next = mutate(state.store[sessionKey]);
        if (!next) {
          return null;
        }
        state.store[sessionKey] = next;
        return next;
      },
    },
  };
});

vi.mock("player-one/plugin-sdk/routing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/routing")>();
  return {
    ...actual,
    normalizeMainKey: () => null,
  };
});

vi.mock("player-one/plugin-sdk/infra-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/infra-runtime")>();
  return {
    ...actual,
    resolveSentryVisibility: () => state.visibility,
    emitSentryEvent: (event: unknown) => state.events.push(event),
    resolveIndicatorType: (status: string) => `indicator:${status}`,
  };
});

vi.mock("player-one/plugin-sdk/runtime-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/runtime-env")>();
  const logger = {
    child: () => logger,
    info: (...args: unknown[]) => state.loggerInfoCalls.push(args),
    warn: (...args: unknown[]) => state.loggerWarnCalls.push(args),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return {
    ...actual,
    getChildLogger: () => logger,
    createSubsystemLogger: () => logger,
  };
});

vi.mock("player-one/plugin-sdk/text-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/text-runtime")>();
  return {
    ...actual,
    redactIdentifier,
  };
});

vi.mock("../../../../src/auto-reply/reply.js", () => ({
  getReplyFromConfig: vi.fn(async () => undefined),
}));

vi.mock("../../../../src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/config/sessions.js")>()),
  loadSessionStore: () => state.store,
  resolveSessionKey: () => "k",
  resolveStorePath: () => "/tmp/store.json",
  updateSessionStore: async (_path: string, _caller: string, updater: (store: typeof state.store) => void) => {
    updater(state.store);
  },
}));

vi.mock("./session-snapshot.js", () => ({
  getSessionSnapshot: () => state.snapshot,
}));

vi.mock("../auth-store.js", () => ({
  WA_WEB_AUTH_DIR: "/tmp/player-one-oauth/whatsapp/default",
  resolveDefaultWebAuthDir: () => "/tmp/player-one-oauth/whatsapp/default",
  hasWebCredsSync: () => false,
  maybeRestoreCredsFromBackup: () => undefined,
  webAuthExists: async () => false,
  logoutWeb: async () => undefined,
  readWebSelfId: () => null,
  getWebAuthAgeMs: () => null,
  logWebSelfId: () => undefined,
  pickWebChannel: async () => undefined,
}));

vi.mock("./loggers.js", () => ({
  whatsappHeartbeatLog: {
    info: (msg: string) => state.heartbeatInfoLogs.push(msg),
    warn: (msg: string) => state.heartbeatWarnLogs.push(msg),
  },
}));

vi.mock("../reconnect.js", () => ({
  newConnectionId: () => "run-1",
}));

vi.mock("../send.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../send.js")>();
  return {
    ...actual,
    sendMessageWhatsApp: vi.fn(async () => ({ messageId: "m1" })),
    sendReactionWhatsApp: vi.fn(async () => undefined),
  };
});

vi.mock("../session.js", () => ({
  formatError: (err: unknown) => `ERR:${String(err)}`,
}));

describe("runWebSentryOnce", () => {
  let senderMock: ReturnType<typeof vi.fn>;
  let sender: typeof sendMessageWhatsApp;
  let replyResolverMock: ReturnType<typeof vi.fn>;
  let replyResolver: typeof getReplyFromConfig;
  let runWebSentryOnce: typeof import("./sentry-runner.js").runWebSentryOnce;

  const buildRunArgs = (overrides: Record<string, unknown> = {}) => ({
    cfg: { agents: { defaults: {} }, session: {} } as never,
    to: "+123",
    sender,
    replyResolver,
    ...overrides,
  });

  beforeEach(async () => {
    vi.resetModules();
    state.visibility = { showAlerts: true, showOk: true, useIndicator: false };
    state.store = { k: { updatedAt: 999, sessionId: "s1" } };
    state.snapshot = {
      key: "k",
      entry: { sessionId: "s1", updatedAt: 123 },
      fresh: false,
      resetPolicy: { mode: "none", atHour: null, idleMinutes: null },
      dailyResetAt: null,
      idleExpiresAt: null,
    };
    state.events = [];
    state.loggerInfoCalls = [];
    state.loggerWarnCalls = [];
    state.heartbeatInfoLogs = [];
    state.heartbeatWarnLogs = [];

    senderMock = vi.fn(async () => ({ messageId: "m1" }));
    sender = senderMock as unknown as typeof sendMessageWhatsApp;
    replyResolverMock = vi.fn(async () => undefined);
    replyResolver = replyResolverMock as unknown as typeof getReplyFromConfig;
    ({ runWebSentryOnce } = await import("./sentry-runner.js"));
  });

  it("supports manual override body dry-run without sending", async () => {
    await runWebSentryOnce(buildRunArgs({ overrideBody: "hello", dryRun: true }));
    expect(senderMock).not.toHaveBeenCalled();
    expect(state.events).toHaveLength(0);
  });

  it("sends HEARTBEAT_OK when reply is empty and showOk is enabled", async () => {
    await runWebSentryOnce(buildRunArgs());
    expect(senderMock).toHaveBeenCalledWith("+123", SENTRY_TOKEN, { verbose: false });
    expect(state.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "ok-empty", silent: false })]),
    );
  });

  it("injects a cron-style Current time line into the heartbeat prompt", async () => {
    await runWebSentryOnce(
      buildRunArgs({
        cfg: { agents: { defaults: { sentry: { prompt: "Ops check" } } }, session: {} } as never,
        dryRun: true,
      }),
    );
    expect(replyResolver).toHaveBeenCalledTimes(1);
    const ctx = replyResolverMock.mock.calls[0]?.[0];
    expect(ctx?.Body).toContain("Ops check");
    expect(ctx?.Body).toContain("Current time: 2026-02-15T00:00:00Z (Pacific/Auckland)");
  });

  it("gives the Current time line the zone the operator-zone rule gives the heartbeat's session", async () => {
    state.snapshot = { ...state.snapshot, key: "agent:jailbot:main" };
    await runWebSentryOnce(
      buildRunArgs({
        cfg: { agents: { defaults: { sentry: { prompt: "Ops check" } } }, session: {} } as never,
        dryRun: true,
      }),
    );
    expect(replyResolverMock.mock.calls[0]?.[0]?.Body).toContain("Current time: 2026-02-15T00:00:00Z (no zone)");
  });

  it("treats heartbeat token-only replies as ok-token and preserves session updatedAt", async () => {
    replyResolverMock.mockResolvedValue({ text: SENTRY_TOKEN });
    await runWebSentryOnce(buildRunArgs());
    expect(state.store.k?.updatedAt).toBe(123);
    expect(senderMock).toHaveBeenCalledWith("+123", SENTRY_TOKEN, { verbose: false });
    expect(state.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "ok-token", silent: false })]),
    );
  });

  it("skips sending alerts when showAlerts is disabled but still emits a skipped event", async () => {
    state.visibility = { showAlerts: false, showOk: true, useIndicator: true };
    replyResolverMock.mockResolvedValue({ text: "ALERT" });
    await runWebSentryOnce(buildRunArgs());
    expect(senderMock).not.toHaveBeenCalled();
    expect(state.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "skipped", reason: "alerts-disabled", preview: "ALERT" }),
      ]),
    );
  });

  it("emits failed events when sending throws and rethrows the error", async () => {
    replyResolverMock.mockResolvedValue({ text: "ALERT" });
    senderMock.mockRejectedValueOnce(new Error("nope"));
    await expect(runWebSentryOnce(buildRunArgs())).rejects.toThrow("nope");
    expect(state.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "failed", reason: "ERR:Error: nope" })]),
    );
  });

  it("redacts recipient and omits body preview in heartbeat logs", async () => {
    replyResolverMock.mockResolvedValue({ text: "sensitive heartbeat body" });
    await runWebSentryOnce(buildRunArgs({ dryRun: true }));

    const expected = redactIdentifier("+123");
    const heartbeatLogs = state.heartbeatInfoLogs.join("\n");
    const childLoggerLogs = state.loggerInfoCalls.map((entry) => JSON.stringify(entry)).join("\n");

    expect(heartbeatLogs).toContain(expected);
    expect(heartbeatLogs).not.toContain("+123");
    expect(heartbeatLogs).not.toContain("sensitive heartbeat body");

    expect(childLoggerLogs).toContain(expected);
    expect(childLoggerLogs).not.toContain("+123");
    expect(childLoggerLogs).not.toContain("sensitive heartbeat body");
    expect(childLoggerLogs).not.toContain('"preview"');
  });
});
