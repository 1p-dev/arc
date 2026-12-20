import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentRunRecord } from "../../agents/subagent-registry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadSessionStore, type SessionEntry } from "../../config/sessions.js";
import { TOP_LEVEL_MARKER } from "../../sessions/session-lineage.js";
import {
  __testing as abortTesting,
  getAbortMemory,
  getAbortMemorySizeForTest,
  isAbortRequestText,
  isAbortTrigger,
  resetAbortMemoryForTest,
  resolveAbortCutoffFromContext,
  resolveSessionEntryForKey,
  setAbortMemory,
  shouldSkipMessageByAbortCutoff,
  stopSubagentsForRequester,
  stopSubagentsForRequesterYielding,
  tryFastAbortFromMessage,
} from "./abort.js";
import { enqueueFollowupRun, getFollowupQueueDepth, type FollowupRun } from "./queue.js";
import { __testing as queueCleanupTesting } from "./queue/cleanup.js";
import { initSessionState } from "./session.js";
import { buildTestCtx } from "./test-ctx.js";

// What a harness session's row says of where it started: nothing recorded unless a test states it, so the stop gate's
// target half reads the stopping turn's own origin (`agents/harness-permissions/drive.ts`, `harnessTargetRefusal`).
const sessionOriginMocks = vi.hoisted(() => ({ origins: new Map<string, string>() }));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => sessionOriginMocks.origins.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
  };
});

vi.mock("../../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(true),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
}));

const commandQueueMocks = vi.hoisted(() => ({
  clearCommandLane: vi.fn(() => 1),
  isCommandLaneCancelled: vi.fn(() => false),
}));

vi.mock("../../process/command-queue.js", () => commandQueueMocks);

const subagentRegistryMocks = vi.hoisted(() => ({
  listSubagentRunsForRequester: vi.fn<(requesterSessionKey: string) => SubagentRunRecord[]>(() => []),
  markSubagentRunTerminated: vi.fn(() => 1),
}));

vi.mock("../../agents/subagent-registry.js", () => ({
  listSubagentRunsForRequester: subagentRegistryMocks.listSubagentRunsForRequester,
  listSubagentRunsForController: subagentRegistryMocks.listSubagentRunsForRequester,
  markSubagentRunTerminated: subagentRegistryMocks.markSubagentRunTerminated,
}));

const acpManagerMocks = vi.hoisted(() => ({
  resolveSession: vi.fn<
    () =>
      | { kind: "none" }
      | {
          kind: "ready";
          sessionKey: string;
          meta: unknown;
        }
  >(() => ({ kind: "none" })),
  cancelSession: vi.fn(async () => {}),
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: acpManagerMocks.resolveSession,
    cancelSession: acpManagerMocks.cancelSession,
  }),
}));

describe("abort detection", () => {
  async function writeSessionStore(
    storePath: string,
    sessionIdsByKey: Record<string, string>,
    nowMs = Date.now(),
    sessionEntriesByKey?: Record<string, Partial<SessionEntry> & { sessionId: string }>,
  ) {
    const storeEntries: Record<string, Partial<SessionEntry> & { sessionId: string; updatedAt: number }> =
      Object.fromEntries(
        Object.entries(sessionIdsByKey).map(([key, sessionId]) => [key, { sessionId, updatedAt: nowMs }]),
      );
    if (sessionEntriesByKey) {
      for (const [key, entry] of Object.entries(sessionEntriesByKey)) {
        storeEntries[key] = { updatedAt: nowMs, ...entry };
      }
    }
    await fs.writeFile(storePath, JSON.stringify(storeEntries, null, 2));
  }

  async function createAbortConfig(params?: {
    commandsTextEnabled?: boolean;
    sessionIdsByKey?: Record<string, string>;
    sessionEntriesByKey?: Record<string, Partial<SessionEntry> & { sessionId: string }>;
    nowMs?: number;
    /** `commands.ownerAllowFrom`: who the operator is on a channel. */
    ownerAllowFrom?: string[];
  }) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-abort-"));
    const storePath = path.join(root, "sessions.json");
    const cfg = {
      session: { store: storePath },
      ...(typeof params?.commandsTextEnabled === "boolean" || params?.ownerAllowFrom
        ? {
            commands: {
              ...(typeof params?.commandsTextEnabled === "boolean" ? { text: params.commandsTextEnabled } : {}),
              // The operator named, and every sender let send commands (a contact in `commands.allowFrom`).
              ...(params?.ownerAllowFrom ? { ownerAllowFrom: params.ownerAllowFrom, allowFrom: { "*": ["*"] } } : {}),
            },
          }
        : {}),
    } as PlayerOneConfig;
    if (params?.sessionIdsByKey || params?.sessionEntriesByKey) {
      await writeSessionStore(storePath, params.sessionIdsByKey ?? {}, params.nowMs, params.sessionEntriesByKey);
    }
    return { root, storePath, cfg };
  }

  async function runStopCommand(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    from: string;
    to: string;
    targetSessionKey?: string;
    messageSid?: string;
    timestamp?: number;
    /** The channel the stop arrives on: Telegram unless a test says otherwise. */
    channel?: string;
    scopes?: string[];
  }) {
    const channel = params.channel ?? "telegram";
    return tryFastAbortFromMessage({
      ctx: buildTestCtx({
        CommandBody: "/stop",
        RawBody: "/stop",
        CommandAuthorized: true,
        SessionKey: params.sessionKey,
        Provider: channel,
        Surface: channel,
        OriginatingChannel: channel,
        ...(params.scopes ? { GatewayClientScopes: params.scopes } : {}),
        From: params.from,
        // The sender's own id, as a channel's ingress sets it: the owner list is matched on it.
        SenderId: params.from.split(":").at(-1),
        To: params.to,
        ...(params.targetSessionKey ? { CommandTargetSessionKey: params.targetSessionKey } : {}),
        ...(params.messageSid ? { MessageSid: params.messageSid } : {}),
        ...(typeof params.timestamp === "number" ? { Timestamp: params.timestamp } : {}),
      }),
      cfg: params.cfg,
    });
  }

  function enqueueQueuedFollowupRun(params: {
    root: string;
    cfg: PlayerOneConfig;
    sessionId: string;
    sessionKey: string;
  }) {
    const followupRun: FollowupRun = {
      prompt: "queued",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: path.join(params.root, "agent"),
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        messageProvider: "telegram",
        agentAccountId: "acct",
        sessionFile: path.join(params.root, "session.jsonl"),
        workspaceDir: path.join(params.root, "workspace"),
        config: params.cfg,
        provider: "anthropic",
        model: "claude-opus-4-5",
        timeoutMs: 1000,
        blockReplyBreak: "text_end",
      },
    };
    enqueueFollowupRun(
      params.sessionKey,
      followupRun,
      { mode: "collect", debounceMs: 0, cap: 20, dropPolicy: "summarize" },
      "none",
    );
  }

  const abortEmbeddedPiRunMock = vi.fn((_sessionId: string) => true);

  function expectSessionLaneCleared(sessionKey: string) {
    expect(commandQueueMocks.clearCommandLane).toHaveBeenCalledWith(`session:${sessionKey}`);
  }

  beforeEach(() => {
    abortTesting.setDepsForTests({
      getAcpSessionManager: (() =>
        ({
          resolveSession: acpManagerMocks.resolveSession,
          cancelSession: acpManagerMocks.cancelSession,
        }) as never) as never,
      abortEmbeddedPiRun: abortEmbeddedPiRunMock as never,
      listSubagentRunsForController: subagentRegistryMocks.listSubagentRunsForRequester,
      markSubagentRunTerminated: subagentRegistryMocks.markSubagentRunTerminated,
    });
    queueCleanupTesting.setDepsForTests({
      resolveEmbeddedSessionLane: (key) => `session:${key.trim() || "main"}`,
      clearCommandLane: commandQueueMocks.clearCommandLane,
    });
    commandQueueMocks.clearCommandLane.mockClear().mockReturnValue(1);
  });

  afterEach(() => {
    sessionOriginMocks.origins.clear();
    abortEmbeddedPiRunMock.mockClear();
    resetAbortMemoryForTest();
    abortTesting.resetDepsForTests();
    queueCleanupTesting.resetDepsForTests();
    commandQueueMocks.clearCommandLane.mockClear().mockReturnValue(1);
    acpManagerMocks.resolveSession.mockReset().mockReturnValue({ kind: "none" });
    acpManagerMocks.cancelSession.mockReset().mockResolvedValue(undefined);
  });

  it("triggerBodyNormalized extracts /stop from RawBody for abort detection", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-abort-"));
    const storePath = path.join(root, "sessions.json");
    const cfg = { session: { store: storePath } } as PlayerOneConfig;

    const groupMessageCtx = {
      Body: `[Context]\nJake: /stop\n[from: Jake]`,
      RawBody: "/stop",
      ChatType: "group",
      SessionKey: "agent:main:whatsapp:group:g1",
    };

    const result = await initSessionState({
      ctx: groupMessageCtx,
      cfg,
      commandAuthorized: true,
    });

    // /stop is detected via exact match in handleAbort, not isAbortTrigger
    expect(result.triggerBodyNormalized).toBe("/stop");
  });

  it("isAbortTrigger matches standalone abort trigger phrases", () => {
    const positives = [
      "stop",
      "esc",
      "abort",
      "wait",
      "exit",
      "interrupt",
      "stop player one",
      "player one stop",
      "stop action",
      "stop current action",
      "stop run",
      "stop current run",
      "stop agent",
      "stop the agent",
      "stop don't do anything",
      "stop dont do anything",
      "stop do not do anything",
      "stop doing anything",
      "do not do that",
      "please stop",
      "stop please",
      "STOP PLAYER ONE",
      "stop player one!!!",
      "stop don’t do anything",
      "detente",
      "detén",
      "arrête",
      "停止",
      "やめて",
      "止めて",
      "रुको",
      "توقف",
      "стоп",
      "остановись",
      "останови",
      "остановить",
      "прекрати",
      "halt",
      "anhalten",
      "aufhören",
      "hoer auf",
      "stopp",
      "pare",
    ];
    for (const candidate of positives) {
      expect(isAbortTrigger(candidate)).toBe(true);
    }

    expect(isAbortTrigger("hello")).toBe(false);
    expect(isAbortTrigger("please do not do that")).toBe(false);
    // /stop is NOT matched by isAbortTrigger - it's handled separately.
    expect(isAbortTrigger("/stop")).toBe(false);
  });

  it("isAbortRequestText aligns abort command semantics", () => {
    expect(isAbortRequestText("/stop")).toBe(true);
    expect(isAbortRequestText("/STOP")).toBe(true);
    expect(isAbortRequestText("/stop!!!")).toBe(true);
    expect(isAbortRequestText("/Stop!!!")).toBe(true);
    expect(isAbortRequestText("stop")).toBe(true);
    expect(isAbortRequestText("Stop")).toBe(true);
    expect(isAbortRequestText("STOP")).toBe(true);
    expect(isAbortRequestText("stop action")).toBe(true);
    expect(isAbortRequestText("stop player one!!!")).toBe(true);
    expect(isAbortRequestText("やめて")).toBe(true);
    expect(isAbortRequestText("остановись")).toBe(true);
    expect(isAbortRequestText("halt")).toBe(true);
    expect(isAbortRequestText("stopp")).toBe(true);
    expect(isAbortRequestText("pare")).toBe(true);
    expect(isAbortRequestText(" توقف ")).toBe(true);
    expect(isAbortRequestText("/stop@player_one_bot", { botUsername: "player_one_bot" })).toBe(true);
    expect(isAbortRequestText("/Stop@player_one_bot", { botUsername: "player_one_bot" })).toBe(true);

    expect(isAbortRequestText("/status")).toBe(false);
    expect(isAbortRequestText("do not do that")).toBe(true);
    expect(isAbortRequestText("please do not do that")).toBe(false);
    expect(isAbortRequestText("/abort")).toBe(false);
  });

  it("removes abort memory entry when flag is reset", () => {
    setAbortMemory("session-1", true);
    expect(getAbortMemory("session-1")).toBe(true);

    setAbortMemory("session-1", false);
    expect(getAbortMemory("session-1")).toBeUndefined();
    expect(getAbortMemorySizeForTest()).toBe(0);
  });

  it("caps abort memory tracking to a bounded max size", () => {
    for (let i = 0; i < 2105; i += 1) {
      setAbortMemory(`session-${i}`, true);
    }
    expect(getAbortMemorySizeForTest()).toBe(2000);
    expect(getAbortMemory("session-0")).toBeUndefined();
    expect(getAbortMemory("session-2104")).toBe(true);
  });

  it("extracts abort cutoff metadata from context", () => {
    expect(
      resolveAbortCutoffFromContext(
        buildTestCtx({
          MessageSid: "42",
          Timestamp: 123,
        }),
      ),
    ).toEqual({
      messageSid: "42",
      timestamp: 123,
    });
  });

  it("treats numeric message IDs at or before cutoff as stale", () => {
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "199",
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "200",
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "201",
      }),
    ).toBe(false);
  });

  it("falls back to timestamp cutoff when message IDs are unavailable", () => {
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 1999,
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 2000,
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 2001,
      }),
    ).toBe(false);
  });

  it("resolves session entry when key exists in store", () => {
    const store = {
      "session-1": { sessionId: "abc", updatedAt: 0 },
    } as const;
    expect(resolveSessionEntryForKey(store, "session-1")).toEqual({
      entry: store["session-1"],
      key: "session-1",
    });
    expect(resolveSessionEntryForKey(store, "session-2")).toEqual({});
    expect(resolveSessionEntryForKey(undefined, "session-1")).toEqual({});
  });

  it("resolves Telegram forum topic session when lookup key has different casing than store", () => {
    // Store normalizes keys to lowercase; caller may pass mixed-case. /stop in topic must find entry.
    const storeKey = "agent:main:telegram:group:-1001234567890:topic:99";
    const lookupKey = "Agent:Main:Telegram:Group:-1001234567890:Topic:99";
    const store = {
      [storeKey]: { sessionId: "pi-topic-99", updatedAt: 0 },
    } as Record<string, { sessionId: string; updatedAt: number }>;
    // Direct lookup fails (store uses lowercase keys); normalization fallback must succeed.
    expect(store[lookupKey]).toBeUndefined();
    const result = resolveSessionEntryForKey(store, lookupKey);
    expect(result.entry?.sessionId).toBe("pi-topic-99");
    expect(result.key).toBe(storeKey);
  });

  it("fast-aborts even when text commands are disabled", async () => {
    const { cfg } = await createAbortConfig({ commandsTextEnabled: false });

    const result = await runStopCommand({
      cfg,
      sessionKey: "telegram:123",
      from: "telegram:123",
      to: "telegram:123",
    });

    expect(result.handled).toBe(true);
  });

  it("fast-abort clears queued followups and session lane", async () => {
    const sessionKey = "telegram:123";
    const sessionId = "session-123";
    const { root, cfg } = await createAbortConfig({
      sessionIdsByKey: { [sessionKey]: sessionId },
    });
    enqueueQueuedFollowupRun({ root, cfg, sessionId, sessionKey });
    expect(getFollowupQueueDepth(sessionKey)).toBe(1);

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:123",
      to: "telegram:123",
    });

    expect(result.handled).toBe(true);
    expect(getFollowupQueueDepth(sessionKey)).toBe(0);
    expectSessionLaneCleared(sessionKey);
  });

  it("the operator's stop from the dashboard on an ACP-bound session triggers ACP cancel", async () => {
    const sessionKey = "agent:codex:acp:test-1";
    const sessionId = "session-123";
    const { cfg } = await createAbortConfig({
      sessionIdsByKey: { [sessionKey]: sessionId },
    });
    acpManagerMocks.resolveSession.mockReturnValue({
      kind: "ready",
      sessionKey,
      meta: {} as never,
    });

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:123",
      to: "telegram:123",
      targetSessionKey: sessionKey,
      channel: "webchat",
      scopes: ["operator.admin"],
    });

    expect(result.handled).toBe(true);
    expect(acpManagerMocks.cancelSession).toHaveBeenCalledWith({
      cfg,
      sessionKey,
      reason: "fast-abort",
    });
  });

  it("ACP cancel failures do not skip queue and lane cleanup", async () => {
    const sessionKey = "agent:codex:acp:test-2";
    const sessionId = "session-456";
    const { root, cfg } = await createAbortConfig({
      sessionIdsByKey: { [sessionKey]: sessionId },
    });
    enqueueQueuedFollowupRun({ root, cfg, sessionId, sessionKey });
    acpManagerMocks.resolveSession.mockReturnValue({
      kind: "ready",
      sessionKey,
      meta: {} as never,
    });
    acpManagerMocks.cancelSession.mockRejectedValueOnce(new Error("cancel failed"));

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:123",
      to: "telegram:123",
      targetSessionKey: sessionKey,
      channel: "webchat",
      scopes: ["operator.admin"],
    });

    expect(result.handled).toBe(true);
    expect(getFollowupQueueDepth(sessionKey)).toBe(0);
    expectSessionLaneCleared(sessionKey);
  });

  // T-9d01c3c8537d: cancelling a harness's running turn meets #207's gate (`commands-acp/gate.ts`). A-1125-10: only its
  // inside half, the rule a message to the harness meets (#208), so the operator's own direct message on a channel may
  // stop one and a contact may not. An allowed sender is not enough.
  describe("who may stop a coding harness's turn", () => {
    /** The operator's own id on Telegram (`commands.ownerAllowFrom`); telegram:123 is a contact. */
    const OPERATOR_TELEGRAM = "telegram:999";
    // A key of its own per test: a refused stop leaves the harness's queued follow-up where it was.
    let harnessKey = "";
    const harnessSessionId = "session-stop-gate";
    let harnessCount = 0;

    async function harnessTurnRunning() {
      harnessKey = `agent:codex:acp:stop-gate-${++harnessCount}`;
      const { root, cfg, storePath } = await createAbortConfig({
        sessionIdsByKey: { [harnessKey]: harnessSessionId },
        ownerAllowFrom: [OPERATOR_TELEGRAM],
      });
      enqueueQueuedFollowupRun({ root, cfg, sessionId: harnessSessionId, sessionKey: harnessKey });
      acpManagerMocks.resolveSession.mockReturnValue({ kind: "ready", sessionKey: harnessKey, meta: {} as never });
      commandQueueMocks.clearCommandLane.mockClear();
      return { cfg, storePath };
    }

    function expectHarnessStillRunning(storePath: string) {
      expect(acpManagerMocks.cancelSession).not.toHaveBeenCalled();
      expect(abortEmbeddedPiRunMock).not.toHaveBeenCalled();
      expect(commandQueueMocks.clearCommandLane).not.toHaveBeenCalled();
      expect(getFollowupQueueDepth(harnessKey)).toBe(1);
      expect(loadSessionStore(storePath, "test")[harnessKey]?.abortedLastRun).toBeUndefined();
    }

    it.each([
      ["an allowlisted Telegram contact", { channel: "telegram" }],
      ["a Telegram context that carries admin scopes", { channel: "telegram", scopes: ["operator.admin"] }],
      ["a write-only dashboard client", { channel: "webchat", scopes: ["operator.write"] }],
    ] as const)("refuses %s, and the harness keeps running", async (_label, sender) => {
      const { cfg, storePath } = await harnessTurnRunning();
      const result = await runStopCommand({
        cfg,
        sessionKey: harnessKey,
        from: "telegram:123",
        to: "telegram:123",
        targetSessionKey: harnessKey,
        channel: sender.channel,
        ...("scopes" in sender ? { scopes: [...sender.scopes] } : {}),
      });
      expect(result).toMatchObject({ handled: true, aborted: false });
      expect(result.refusal).toMatch(/^To stop a coding harness's turn, open its chat on the dashboard/);
      expect(result.refusal).toContain("may not message a coding harness");
      expectHarnessStillRunning(storePath);
    });

    it("lets the operator stop it from their own Telegram direct message", async () => {
      const { cfg } = await harnessTurnRunning();
      const result = await runStopCommand({
        cfg,
        sessionKey: harnessKey,
        from: OPERATOR_TELEGRAM,
        to: OPERATOR_TELEGRAM,
        targetSessionKey: harnessKey,
        channel: "telegram",
      });
      expect(result.refusal).toBeUndefined();
      expect(result).toMatchObject({ handled: true, aborted: true });
      expect(acpManagerMocks.cancelSession).toHaveBeenCalledWith({ cfg, sessionKey: harnessKey, reason: "fast-abort" });
    });

    it("refuses the operator's own stop from a Telegram group chat", async () => {
      const { cfg, storePath } = await harnessTurnRunning();
      const result = await runStopCommand({
        cfg,
        // A group chat never drives a harness, the operator's own message included (#208).
        sessionKey: "agent:main:telegram:group:-100123",
        from: OPERATOR_TELEGRAM,
        to: "telegram:-100123",
        targetSessionKey: harnessKey,
        channel: "telegram",
      });
      expect(result.refusal).toMatch(/^To stop a coding harness's turn/);
      expectHarnessStillRunning(storePath);
    });

    it("refuses the operator's stop when the harness's session was started from outside", async () => {
      const { cfg, storePath } = await harnessTurnRunning();
      sessionOriginMocks.origins.set(harnessKey, "contact");
      const result = await runStopCommand({
        cfg,
        // The sender's own chat, so only the harness's recorded origin can refuse it: the target half.
        sessionKey: "agent:main:main",
        from: "webchat:1",
        to: "webchat:1",
        targetSessionKey: harnessKey,
        channel: "webchat",
        scopes: ["operator.admin"],
      });
      expect(result.refusal).toMatch(/^To stop a coding harness's turn/);
      expectHarnessStillRunning(storePath);
    });

    it("lets the operator stop it from the dashboard", async () => {
      const { cfg } = await harnessTurnRunning();
      const result = await runStopCommand({
        cfg,
        sessionKey: harnessKey,
        from: "webchat:1",
        to: "webchat:1",
        targetSessionKey: harnessKey,
        channel: "webchat",
        scopes: ["operator.admin"],
      });
      expect(result).toMatchObject({ handled: true, aborted: true });
      expect(result.refusal).toBeUndefined();
      expect(acpManagerMocks.cancelSession).toHaveBeenCalledWith({ cfg, sessionKey: harnessKey, reason: "fast-abort" });
      expect(getFollowupQueueDepth(harnessKey)).toBe(0);
    });

    it("leaves an allowed Telegram sender's stop on an ordinary agent's turn as it was", async () => {
      const sessionKey = "agent:main:telegram:direct:123";
      const { cfg } = await createAbortConfig({ sessionIdsByKey: { [sessionKey]: "session-ordinary" } });
      const result = await runStopCommand({
        cfg,
        sessionKey,
        from: "telegram:123",
        to: "telegram:123",
        targetSessionKey: sessionKey,
      });
      expect(result).toMatchObject({ handled: true, aborted: true });
      expect(result.refusal).toBeUndefined();
      expect(abortEmbeddedPiRunMock).toHaveBeenCalledWith("session-ordinary");
    });
  });

  it("persists abort cutoff metadata on /stop when command and target session match", async () => {
    const sessionKey = "telegram:123";
    const sessionId = "session-123";
    const { storePath, cfg } = await createAbortConfig({
      sessionIdsByKey: { [sessionKey]: sessionId },
    });

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:123",
      to: "telegram:123",
      messageSid: "55",
      timestamp: 1234567890000,
    });

    expect(result.handled).toBe(true);
    const store = loadSessionStore(storePath, "test") as Record<string, unknown>;
    const entry = store[sessionKey] as {
      abortedLastRun?: boolean;
      abortCutoffMessageSid?: string;
      abortCutoffTimestamp?: number;
    };
    expect(entry.abortedLastRun).toBe(true);
    expect(entry.abortCutoffMessageSid).toBe("55");
    expect(entry.abortCutoffTimestamp).toBe(1234567890000);
  });

  it("does not persist cutoff metadata when native /stop targets a different session", async () => {
    const slashSessionKey = "telegram:slash:123";
    const targetSessionKey = "agent:main:telegram:group:123";
    const targetSessionId = "session-target";
    const { storePath, cfg } = await createAbortConfig({
      sessionIdsByKey: { [targetSessionKey]: targetSessionId },
    });

    const result = await runStopCommand({
      cfg,
      sessionKey: slashSessionKey,
      from: "telegram:123",
      to: "telegram:123",
      targetSessionKey,
      messageSid: "999",
      timestamp: 1234567890000,
    });

    expect(result.handled).toBe(true);
    const store = loadSessionStore(storePath, "test") as Record<string, unknown>;
    const entry = store[targetSessionKey] as {
      abortedLastRun?: boolean;
      abortCutoffMessageSid?: string;
      abortCutoffTimestamp?: number;
    };
    expect(entry.abortedLastRun).toBe(true);
    expect(entry.abortCutoffMessageSid).toBeUndefined();
    expect(entry.abortCutoffTimestamp).toBeUndefined();
  });

  it("fast-abort stops active subagent runs for requester session", async () => {
    const sessionKey = "telegram:parent";
    const childKey = "agent:main:subagent:child-1";
    const sessionId = "session-parent";
    const childSessionId = "session-child";
    const { cfg } = await createAbortConfig({
      sessionIdsByKey: {
        [sessionKey]: sessionId,
        [childKey]: childSessionId,
      },
    });

    subagentRegistryMocks.listSubagentRunsForRequester.mockReturnValueOnce([
      {
        runId: "run-1",
        childSessionKey: childKey,
        requesterSessionKey: sessionKey,
        requesterDisplayKey: "telegram:parent",
        task: "do work",
        cleanup: "keep",
        createdAt: Date.now(),
      },
    ]);

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:parent",
      to: "telegram:parent",
    });

    expect(result.stoppedSubagents).toBe(1);
    expectSessionLaneCleared(childKey);
  });

  it("cascade stop kills depth-2 children when stopping depth-1 agent", async () => {
    const sessionKey = "telegram:parent";
    const depth1Key = "agent:main:subagent:child-1";
    const depth2Key = "agent:main:subagent:child-1:subagent:grandchild-1";
    const sessionId = "session-parent";
    const depth1SessionId = "session-child";
    const depth2SessionId = "session-grandchild";
    const { cfg } = await createAbortConfig({
      sessionIdsByKey: {
        [sessionKey]: sessionId,
        [depth1Key]: depth1SessionId,
        [depth2Key]: depth2SessionId,
      },
    });

    // First call: main session lists depth-1 children
    // Second call (cascade): depth-1 session lists depth-2 children
    // Third call (cascade from depth-2): no further children
    subagentRegistryMocks.listSubagentRunsForRequester
      .mockReturnValueOnce([
        {
          runId: "run-1",
          childSessionKey: depth1Key,
          requesterSessionKey: sessionKey,
          requesterDisplayKey: "telegram:parent",
          task: "orchestrator",
          cleanup: "keep",
          createdAt: Date.now(),
        },
      ])
      .mockReturnValueOnce([
        {
          runId: "run-2",
          childSessionKey: depth2Key,
          requesterSessionKey: depth1Key,
          requesterDisplayKey: depth1Key,
          task: "leaf worker",
          cleanup: "keep",
          createdAt: Date.now(),
        },
      ])
      .mockReturnValueOnce([]);

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:parent",
      to: "telegram:parent",
    });

    // Should stop both depth-1 and depth-2 agents (cascade)
    expect(result.stoppedSubagents).toBe(2);
    expectSessionLaneCleared(depth1Key);
    expectSessionLaneCleared(depth2Key);
  });

  it("cascade stop traverses ended depth-1 parents to stop active depth-2 children", async () => {
    subagentRegistryMocks.listSubagentRunsForRequester.mockClear();
    subagentRegistryMocks.markSubagentRunTerminated.mockClear();
    const sessionKey = "telegram:parent";
    const depth1Key = "agent:main:subagent:child-ended";
    const depth2Key = "agent:main:subagent:child-ended:subagent:grandchild-active";
    const now = Date.now();
    const { cfg } = await createAbortConfig({
      nowMs: now,
      sessionIdsByKey: {
        [sessionKey]: "session-parent",
        [depth1Key]: "session-child-ended",
        [depth2Key]: "session-grandchild-active",
      },
    });

    // main -> ended depth-1 parent
    // depth-1 parent -> active depth-2 child
    // depth-2 child -> none
    subagentRegistryMocks.listSubagentRunsForRequester
      .mockReturnValueOnce([
        {
          runId: "run-1",
          childSessionKey: depth1Key,
          requesterSessionKey: sessionKey,
          requesterDisplayKey: "telegram:parent",
          task: "orchestrator",
          cleanup: "keep",
          createdAt: now - 1_000,
          endedAt: now - 500,
          outcome: { status: "ok" },
        },
      ])
      .mockReturnValueOnce([
        {
          runId: "run-2",
          childSessionKey: depth2Key,
          requesterSessionKey: depth1Key,
          requesterDisplayKey: depth1Key,
          task: "leaf worker",
          cleanup: "keep",
          createdAt: now - 500,
        },
      ])
      .mockReturnValueOnce([]);

    const result = await runStopCommand({
      cfg,
      sessionKey,
      from: "telegram:parent",
      to: "telegram:parent",
    });

    // Should skip killing the ended depth-1 run itself, but still kill depth-2.
    expect(result.stoppedSubagents).toBe(1);
    expectSessionLaneCleared(depth2Key);
    expect(subagentRegistryMocks.markSubagentRunTerminated).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-2", childSessionKey: depth2Key }),
    );
  });

  it("yielding cascade releases the event loop between child stops", async () => {
    subagentRegistryMocks.listSubagentRunsForRequester.mockClear();
    subagentRegistryMocks.markSubagentRunTerminated.mockClear();
    const sessionKey = "telegram:parent";
    const firstChildKey = "agent:main:subagent:first";
    const secondChildKey = "agent:main:subagent:second";
    const { cfg } = await createAbortConfig({
      sessionIdsByKey: {
        [firstChildKey]: "session-first",
        [secondChildKey]: "session-second",
      },
    });
    subagentRegistryMocks.listSubagentRunsForRequester
      .mockReturnValueOnce([
        {
          runId: "run-first",
          childSessionKey: firstChildKey,
          requesterSessionKey: sessionKey,
          requesterDisplayKey: sessionKey,
          task: "first",
          cleanup: "keep",
          createdAt: Date.now(),
        },
        {
          runId: "run-second",
          childSessionKey: secondChildKey,
          requesterSessionKey: sessionKey,
          requesterDisplayKey: sessionKey,
          task: "second",
          cleanup: "keep",
          createdAt: Date.now(),
        },
      ])
      .mockReturnValue([]);

    const stopping = stopSubagentsForRequesterYielding({
      cfg,
      requesterSessionKey: sessionKey,
    });

    expect(subagentRegistryMocks.markSubagentRunTerminated).toHaveBeenCalledTimes(1);
    await expect(stopping).resolves.toEqual({ stopped: 2 });
    expect(subagentRegistryMocks.markSubagentRunTerminated).toHaveBeenCalledTimes(2);
  });

  it("stops only the children the caller may reach, and walks none past them: an app's abort stays in its project", async () => {
    // The #206 delta review, P3 2: a subagent moved to another project is not the app's to stop.
    subagentRegistryMocks.listSubagentRunsForRequester.mockClear();
    subagentRegistryMocks.markSubagentRunTerminated.mockClear();
    const sessionKey = "agent:main:main";
    const inProject = "agent:main:subagent:in-a";
    const moved = "agent:main:subagent:moved-to-b";
    const { cfg } = await createAbortConfig({
      sessionIdsByKey: { [inProject]: "session-in-a", [moved]: "session-moved" },
    });
    const run = (runId: string, childSessionKey: string) => ({
      runId,
      childSessionKey,
      requesterSessionKey: sessionKey,
      requesterDisplayKey: sessionKey,
      task: runId,
      cleanup: "keep" as const,
      createdAt: Date.now(),
    });
    subagentRegistryMocks.listSubagentRunsForRequester
      .mockReturnValueOnce([run("run-in-a", inProject), run("run-moved", moved)])
      .mockReturnValue([]);

    const result = await stopSubagentsForRequesterYielding({
      cfg,
      requesterSessionKey: sessionKey,
      mayReach: (key) => key !== moved,
    });

    expect(result).toEqual({ stopped: 1 });
    expect(subagentRegistryMocks.markSubagentRunTerminated).toHaveBeenCalledTimes(1);
    // The moved child was not walked: its own runs were never listed.
    expect(subagentRegistryMocks.listSubagentRunsForRequester.mock.calls.map((call) => call[0])).not.toContain(moved);
  });

  it("skips and does not walk a child whose SessionStore reportsTo moved under another manager", async () => {
    const leadA = "agent:main:subagent:lead-a";
    const leadB = "agent:main:subagent:lead-b";
    const stayed = "agent:main:subagent:stayed-worker";
    const moved = "agent:main:subagent:moved-worker";
    const movedGrandchild = "agent:main:subagent:moved-grandchild";
    const { cfg } = await createAbortConfig({
      sessionEntriesByKey: {
        [stayed]: { sessionId: "session-stayed", spawnedBy: leadA },
        [moved]: { sessionId: "session-moved", spawnedBy: leadA, reportsTo: leadB },
        [movedGrandchild]: { sessionId: "session-moved-gc", spawnedBy: moved },
      },
    });
    const run = (runId: string, childSessionKey: string, requesterSessionKey: string): SubagentRunRecord => ({
      runId,
      childSessionKey,
      requesterSessionKey,
      requesterDisplayKey: requesterSessionKey,
      task: runId,
      cleanup: "keep",
      createdAt: Date.now(),
    });
    const byController = new Map<string, SubagentRunRecord[]>([
      [leadA, [run("run-stayed", stayed, leadA), run("run-moved", moved, leadA)]],
      [moved, [run("run-moved-gc", movedGrandchild, moved)]],
    ]);

    for (const mode of ["sync", "yielding"] as const) {
      subagentRegistryMocks.listSubagentRunsForRequester.mockReset().mockImplementation((key) => {
        return byController.get(key) ?? [];
      });
      subagentRegistryMocks.markSubagentRunTerminated.mockClear();

      const result =
        mode === "sync"
          ? stopSubagentsForRequester({ cfg, requesterSessionKey: leadA })
          : await stopSubagentsForRequesterYielding({ cfg, requesterSessionKey: leadA });

      expect(result, mode).toEqual({ stopped: 1 });
      expect(subagentRegistryMocks.markSubagentRunTerminated, mode).toHaveBeenCalledTimes(1);
      expect(subagentRegistryMocks.markSubagentRunTerminated, mode).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-stayed", childSessionKey: stayed }),
      );
      expect(
        subagentRegistryMocks.listSubagentRunsForRequester.mock.calls.map((call) => call[0]),
        mode,
      ).not.toContain(moved);
    }
  });

  it("skips and does not walk a child detached with TOP_LEVEL_MARKER, even if its own run ended", async () => {
    const leadA = "agent:main:subagent:lead-a";
    const detachedActive = "agent:main:subagent:detached-active";
    const detachedEnded = "agent:main:subagent:detached-ended";
    const detachedGrandchild = "agent:main:subagent:detached-grandchild";
    const now = Date.now();
    const { cfg } = await createAbortConfig({
      sessionEntriesByKey: {
        [detachedActive]: { sessionId: "session-det-active", spawnedBy: leadA, reportsTo: TOP_LEVEL_MARKER },
        [detachedEnded]: { sessionId: "session-det-ended", spawnedBy: leadA, reportsTo: TOP_LEVEL_MARKER },
        [detachedGrandchild]: { sessionId: "session-det-gc", spawnedBy: detachedEnded },
      },
    });
    const byController = new Map<string, SubagentRunRecord[]>([
      [
        leadA,
        [
          {
            runId: "run-det-active",
            childSessionKey: detachedActive,
            requesterSessionKey: leadA,
            requesterDisplayKey: leadA,
            task: "detached active",
            cleanup: "keep",
            createdAt: now - 1_000,
          },
          {
            runId: "run-det-ended",
            childSessionKey: detachedEnded,
            requesterSessionKey: leadA,
            requesterDisplayKey: leadA,
            task: "detached ended",
            cleanup: "keep",
            createdAt: now - 2_000,
            endedAt: now - 500,
          },
        ],
      ],
      [
        detachedEnded,
        [
          {
            runId: "run-det-gc",
            childSessionKey: detachedGrandchild,
            requesterSessionKey: detachedEnded,
            requesterDisplayKey: detachedEnded,
            task: "detached grandchild",
            cleanup: "keep",
            createdAt: now - 400,
          },
        ],
      ],
    ]);

    for (const mode of ["sync", "yielding"] as const) {
      subagentRegistryMocks.listSubagentRunsForRequester.mockReset().mockImplementation((key) => {
        return byController.get(key) ?? [];
      });
      subagentRegistryMocks.markSubagentRunTerminated.mockClear();

      const result =
        mode === "sync"
          ? stopSubagentsForRequester({ cfg, requesterSessionKey: leadA })
          : await stopSubagentsForRequesterYielding({ cfg, requesterSessionKey: leadA });

      expect(result, mode).toEqual({ stopped: 0 });
      expect(subagentRegistryMocks.markSubagentRunTerminated, mode).not.toHaveBeenCalled();
      const walked = subagentRegistryMocks.listSubagentRunsForRequester.mock.calls.map((call) => call[0]);
      expect(walked, mode).not.toContain(detachedActive);
      expect(walked, mode).not.toContain(detachedEnded);
    }
  });

  it("still stops ordinary, reparented, and legacy stub children and walks their descendants", async () => {
    const leadA = "agent:main:subagent:lead-a";
    const leadB = "agent:main:subagent:lead-b";
    const ordinary = "agent:main:subagent:ordinary-child";
    const reparented = "agent:main:subagent:reparented-child";
    const reparentedGrandchild = "agent:main:subagent:reparented-grandchild";
    const legacyStub = "agent:main:subagent:legacy-stub";
    const { cfg } = await createAbortConfig({
      sessionEntriesByKey: {
        [ordinary]: { sessionId: "session-ord", spawnedBy: leadB },
        [reparented]: { sessionId: "session-rep", spawnedBy: leadA, reportsTo: leadB },
        [reparentedGrandchild]: { sessionId: "session-rep-gc", spawnedBy: reparented },
        [legacyStub]: { sessionId: "session-legacy" },
      },
    });
    const run = (runId: string, childSessionKey: string, requesterSessionKey: string): SubagentRunRecord => ({
      runId,
      childSessionKey,
      requesterSessionKey,
      requesterDisplayKey: requesterSessionKey,
      task: runId,
      cleanup: "keep",
      createdAt: Date.now(),
    });
    const byController = new Map<string, SubagentRunRecord[]>([
      [
        leadB,
        [run("run-ord", ordinary, leadB), run("run-rep", reparented, leadB), run("run-legacy", legacyStub, leadB)],
      ],
      [reparented, [run("run-rep-gc", reparentedGrandchild, reparented)]],
    ]);

    for (const mode of ["sync", "yielding"] as const) {
      subagentRegistryMocks.listSubagentRunsForRequester.mockReset().mockImplementation((key) => {
        return byController.get(key) ?? [];
      });
      subagentRegistryMocks.markSubagentRunTerminated.mockClear();

      const result =
        mode === "sync"
          ? stopSubagentsForRequester({ cfg, requesterSessionKey: leadB })
          : await stopSubagentsForRequesterYielding({ cfg, requesterSessionKey: leadB });

      expect(result, mode).toEqual({ stopped: 4 });
      expect(subagentRegistryMocks.markSubagentRunTerminated, mode).toHaveBeenCalledTimes(4);
      for (const [runId, childSessionKey] of [
        ["run-ord", ordinary],
        ["run-rep", reparented],
        ["run-rep-gc", reparentedGrandchild],
        ["run-legacy", legacyStub],
      ] as const) {
        expect(subagentRegistryMocks.markSubagentRunTerminated, mode).toHaveBeenCalledWith(
          expect.objectContaining({ runId, childSessionKey }),
        );
      }
    }
  });
});
