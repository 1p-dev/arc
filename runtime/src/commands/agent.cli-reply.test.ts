import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import * as cliRunnerModule from "../agents/cli-runner.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../agents/context-cache.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { transcriptHasSessionInputDelivery } from "../agents/session-input/gateway.js";
import { createSessionInputDeliveryService } from "../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { onUserMessagePersisted, type PersistedUserMessage } from "../agents/session-input/user-message-persisted.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../config/sessions.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import {
  onAgentEvent,
  resetAgentEventsForTest,
  resetAgentRunContextForTest,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import type { RuntimeEnv } from "../runtime.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { agentCommandFromIngress } from "./agent.js";

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => []),
}));

vi.mock("../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

const configSpy = vi.spyOn(configModule, "loadConfig");
const readConfigFileSnapshotForWriteSpy = vi.spyOn(configModule, "readConfigFileSnapshotForWrite");
const runCliAgentSpy = vi.spyOn(cliRunnerModule, "runCliAgent");

const openDbs: DatabaseSync[] = [];
const openServices: Array<{ stop(): void }> = [];

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "player-one-cli-reply-" });
}

function writeSessionStoreSeed(storePath: string, sessions: Record<string, Record<string, unknown>>) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(sessions, null, 2));
}

function mockCliConfig(home: string, storePath: string): PlayerOneConfig {
  const cfg = {
    agents: {
      defaults: {
        model: { primary: "claude-cli/opus", fallbacks: [] },
        models: { "claude-cli/opus": {} },
        workspace: path.join(home, "workspace"),
      },
    },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;
  setProvidersDbPathForTests(path.join(home, "providers.db"));
  if (!getProvider("claude-cli")) {
    upsertProvider({ id: "claude-cli", type: "claude-cli", enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  configSpy.mockReturnValue(cfg);
  return cfg;
}

function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for queued CLI turn to settle"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  runCliAgentSpy.mockReset();
  seedConnectedRoutingDefaultChain(["claude-cli/opus"]);
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  clearSessionStoreCacheForTest();
  resetAgentEventsForTest();
  resetAgentRunContextForTest();
  resetPluginRuntimeStateForTest();
  configModule.clearRuntimeConfigSnapshot();
  readConfigFileSnapshotForWriteSpy.mockResolvedValue({
    snapshot: { valid: false, resolved: {} as PlayerOneConfig },
    writeOptions: {},
  } as Awaited<ReturnType<typeof configModule.readConfigFileSnapshotForWrite>>);
});

afterEach(() => {
  for (const service of openServices.splice(0)) {
    service.stop();
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  setProvidersDbPathForTests(null);
  resetModelFallbackFixture();
});

describe("command-line backend replies through agent ingress", () => {
  it("saves and broadcasts a typed turn once and appends later turns cleanly", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const sessionId = "session-cli-typed";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, store);

      runCliAgentSpy.mockResolvedValueOnce({
        payloads: [{ text: "Four." }],
        meta: {
          durationMs: 12,
          agentMeta: {
            sessionId: "cli-sess-typed-1",
            provider: "claude-cli",
            model: "opus",
            usage: { input: 11, output: 7, total: 18 },
          },
        },
      } as never);

      const timeline: string[] = [];
      const durableUpdates: SessionTranscriptUpdate[] = [];
      const agentEvents: AgentEventPayload[] = [];
      const stopTranscript = onSessionTranscriptUpdate((update) => {
        if (update.sessionKey === sessionKey && update.message) {
          durableUpdates.push(update);
          const role = (update.message as { role?: unknown }).role;
          if (typeof role === "string") {
            timeline.push(`transcript:${role}`);
          }
        }
      });
      const stopAgent = onAgentEvent((evt) => {
        if (evt.runId !== "run-cli-typed-1") {
          return;
        }
        agentEvents.push(evt);
        if (evt.stream === "lifecycle" && typeof evt.data?.phase === "string") {
          timeline.push(`lifecycle:${evt.data.phase}`);
        } else if (evt.stream === "assistant") {
          timeline.push("stream:assistant");
        }
      });

      try {
        await agentCommandFromIngress(
          {
            message: "What is 2+2?",
            sessionKey,
            runId: "run-cli-typed-1",
            clientMessageId: "cmid-typed-1",
            inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            allowModelOverride: false,
          },
          runtime,
        );
      } finally {
        stopTranscript();
        stopAgent();
      }

      const persistedStore = loadSessionStore(store, "test") as Record<string, { sessionFile?: string }>;
      const sessionFile = persistedStore[sessionKey]?.sessionFile;
      expect(sessionFile).toBeTruthy();

      const messages = readSessionMessages(sessionId, store, sessionFile);
      expect(messages).toHaveLength(2);
      expect(messages).toMatchObject([
        {
          role: "user",
          content: "What is 2+2?",
          idempotencyKey: "run-cli-typed-1",
          __playerOne: { clientMessageId: "cmid-typed-1" },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Four." }],
          provider: "claude-cli",
          model: "opus",
          usage: { input: 11, output: 7, totalTokens: 18 },
        },
      ]);

      expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
      expect(durableUpdates.every((u) => typeof u.messageId === "string" && u.messageId.length > 0)).toBe(true);
      expect(agentEvents.filter((e) => e.stream === "assistant")).toHaveLength(1);
      expect(timeline).toEqual([
        "lifecycle:start",
        "stream:assistant",
        "transcript:user",
        "transcript:assistant",
        "lifecycle:end",
      ]);

      // Second typed turn appends once more without duplicating Turn 1.
      runCliAgentSpy.mockResolvedValueOnce({
        payloads: [{ text: "Six." }],
        meta: {
          durationMs: 10,
          agentMeta: {
            sessionId: "cli-sess-typed-1",
            provider: "claude-cli",
            model: "opus",
            usage: { input: 15, output: 5, total: 20 },
          },
        },
      } as never);

      await agentCommandFromIngress(
        {
          message: "And 3+3?",
          sessionKey,
          runId: "run-cli-typed-2",
          clientMessageId: "cmid-typed-2",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
        },
        runtime,
      );

      expect(runCliAgentSpy.mock.calls[1]?.[0]?.cliSessionId).toBe("cli-sess-typed-1");
      const afterSecond = readSessionMessages(sessionId, store, sessionFile);
      expect(afterSecond).toHaveLength(4);
      expect(afterSecond.slice(2)).toMatchObject([
        { role: "user", content: "And 3+3?", __playerOne: { clientMessageId: "cmid-typed-2" } },
        { role: "assistant", content: [{ type: "text", text: "Six." }] },
      ]);
    });
  });

  it("saves and broadcasts a queued composer turn once and settles the queue row", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:webchat:cli-queued";
      const sessionId = "session-cli-queued";
      const sessionFile = path.join(home, `${sessionId}.jsonl`);
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId,
          sessionFile,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      runCliAgentSpy.mockResolvedValueOnce({
        payloads: [{ text: "Queued answer." }],
        meta: {
          durationMs: 14,
          agentMeta: {
            sessionId: "cli-sess-queued-1",
            provider: "claude-cli",
            model: "opus",
            usage: { input: 8, output: 6, total: 14 },
          },
        },
      } as never);

      const db = new DatabaseSync(":memory:");
      migratePlayerOneDb(db);
      openDbs.push(db);
      const queueStore = createSessionInputQueueStore(db);

      const persistedUsers: PersistedUserMessage[] = [];
      const stopPersisted = onUserMessagePersisted((event) => {
        if (event.sessionKey === sessionKey) {
          persistedUsers.push(event);
        }
      });
      const durableAssistant: SessionTranscriptUpdate[] = [];
      const stopTranscript = onSessionTranscriptUpdate((update) => {
        if (
          update.sessionKey === sessionKey &&
          (update.message as { role?: unknown } | undefined)?.role === "assistant"
        ) {
          durableAssistant.push(update);
        }
      });

      const service = createSessionInputDeliveryService({
        store: queueStore,
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
        pollMs: 60_000,
        hasPersisted: (item) => transcriptHasSessionInputDelivery(sessionFile, item.idempotencyKey),
        trySteer: () => false,
        runTurn: async (item, signal, onDispatchStart) => {
          onDispatchStart();
          if (item.payload.input.kind !== "user") {
            throw new Error("Expected user payload");
          }
          await agentCommandFromIngress(
            {
              message: item.payload.input.text,
              sessionKey: item.sessionKey,
              runId: `queued-run:${item.deliveryId}`,
              clientMessageId: item.idempotencyKey,
              sessionInputDispatch: true,
              abortSignal: signal,
              inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
              senderIsOwner: true,
              ownerAuthoritySource: "connection",
              allowModelOverride: false,
            },
            runtime,
          );
        },
        appendFailureNotice: async () => {},
        subscribeUserMessagePersisted: onUserMessagePersisted,
      });
      openServices.push(service);
      service.start();

      try {
        service.enqueueComposerMessage({
          delivery: {
            sessionKey,
            idempotencyKey: "cmid-queued-1",
            input: { kind: "user", text: "Handle this next" },
            steerMode: "defer",
          },
          steerMode: "defer",
          displayText: "Handle this next",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        });

        await waitFor(
          () =>
            runCliAgentSpy.mock.calls.length === 1 &&
            service.getComposerQueueSnapshot(sessionKey).items.length === 0 &&
            durableAssistant.length === 1,
        );
      } finally {
        stopPersisted();
        stopTranscript();
      }

      expect(persistedUsers).toEqual([{ sessionKey, clientMessageId: "cmid-queued-1" }]);
      expect(transcriptHasSessionInputDelivery(sessionFile, "cmid-queued-1")).toBe(true);
      expect(durableAssistant).toHaveLength(1);

      const messages = readSessionMessages(sessionId, storePath, sessionFile);
      expect(messages).toHaveLength(2);
      expect(messages).toMatchObject([
        {
          role: "user",
          content: "Handle this next",
          __playerOne: { clientMessageId: "cmid-queued-1" },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Queued answer." }],
          provider: "claude-cli",
          model: "opus",
          usage: { input: 8, output: 6, totalTokens: 14 },
        },
      ]);
    });
  });

  it("saves and broadcasts a team-chat turn once with usage and lifecycle events", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:subagent:cli-team-reply";
      const sessionId = "session-cli-team-reply";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, store);

      runCliAgentSpy.mockResolvedValueOnce({
        payloads: [{ text: "Team reply." }],
        meta: {
          durationMs: 9,
          agentMeta: {
            sessionId: "cli-sess-team-1",
            provider: "claude-cli",
            model: "opus",
            usage: { input: 10, output: 5, total: 15 },
          },
        },
      } as never);

      const durableUpdates: SessionTranscriptUpdate[] = [];
      const agentStreams: string[] = [];
      const stopTranscript = onSessionTranscriptUpdate((update) => {
        if (update.sessionKey === sessionKey && update.message) {
          durableUpdates.push(update);
        }
      });
      const stopAgent = onAgentEvent((evt) => {
        if (evt.runId !== "run-cli-team-1") {
          return;
        }
        if (evt.stream === "lifecycle" && typeof evt.data?.phase === "string") {
          agentStreams.push(`lifecycle:${evt.data.phase}`);
        } else if (evt.stream === "assistant") {
          agentStreams.push("stream:assistant");
        }
      });

      try {
        await agentCommandFromIngress(
          {
            message: "Review this patch",
            sessionKey,
            runId: "run-cli-team-1",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:coordinator:main",
              sourceTool: "teammate",
              origin: "operator",
            },
            teamChat: {
              record: {
                threadId: "thread-cli-1",
                fromAgentId: "coordinator",
                fromSessionKey: "agent:coordinator:main",
                toAgentId: "main",
                toSessionKey: sessionKey,
                deliveryMode: "wake",
                direction: "incoming",
                runId: "provisional-run",
              },
              captureReply: true,
              runId: "run-cli-team-1",
              sessionKey,
              replyRoute: { deliver: false, channel: "webchat" },
            },
            senderIsOwner: true,
            allowModelOverride: false,
          },
          runtime,
        );
      } finally {
        stopTranscript();
        stopAgent();
      }

      const persistedStore = loadSessionStore(store, "test") as Record<string, { sessionFile?: string }>;
      const sessionFile = persistedStore[sessionKey]?.sessionFile;
      const messages = readSessionMessages(sessionId, store, sessionFile);
      expect(messages).toHaveLength(2);
      expect(messages).toMatchObject([
        {
          role: "user",
          content: "Review this patch",
          idempotencyKey: "run-cli-team-1",
          teamChat: { direction: "incoming", runId: "run-cli-team-1" },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Team reply." }],
          provider: "claude-cli",
          model: "opus",
          usage: { input: 10, output: 5, totalTokens: 15 },
        },
      ]);
      expect((messages[1] as { teamChat?: unknown }).teamChat).toBeUndefined();
      expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
      expect(agentStreams).toEqual(["lifecycle:start", "stream:assistant", "lifecycle:end"]);
    });
  });
});
