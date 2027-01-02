import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ollamaPlugin from "../../extensions/ollama/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../agents/context-cache.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { __testing as gatewaySessionInputTesting } from "../agents/session-input/gateway.js";
import { createSessionInputDeliveryService } from "../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  deleteSessionStoreEntries,
  loadSessionStore,
  mutateSessionStoreEntry,
} from "../config/sessions.js";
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
import { agentCommandFromIngress } from "./agent.js";

type CliActiveRunsModule = typeof import("../agents/cli-active-runs.js");

async function loadCliActiveRuns(): Promise<CliActiveRunsModule | null> {
  try {
    return await import("../agents/cli-active-runs.js");
  } catch {
    return null;
  }
}

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
}));

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([ollamaPlugin]);

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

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

const SUPERSEDED_ABORT_NOTICE_TEXT =
  "[Response interrupted: Replaced by a newer message. " +
  "The turn above was stopped and will not be restarted automatically.]";

const openDbs: DatabaseSync[] = [];
const openServices: Array<{ stop(): void }> = [];

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "player-one-cli-op-stop-" });
}

function writeSessionStoreSeed(storePath: string, sessions: Record<string, Record<string, unknown>>) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(sessions, null, 2));
}

function mockCliConfig(home: string, storePath: string): PlayerOneConfig {
  const workspaceDir = path.join(home, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const cfg = {
    agents: {
      defaults: {
        model: { primary: "claude-cli/opus", fallbacks: [] },
        models: { "claude-cli/opus": {} },
        workspace: workspaceDir,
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

function writeClaudeProofSessionFile(home: string, sessionId: string): void {
  const workspaceDir = path.join(home, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const slug = fs.realpathSync(workspaceDir).replace(/[^a-zA-Z0-9]/g, "-");
  const filePath = path.join(home, ".claude", "projects", slug, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({ type: "user", sessionId })}\n`);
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
        reject(new Error("Timed out waiting for end-to-end CLI stop flow"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function createDeferredManagedRun() {
  let resolveWait!: (result: {
    reason: "exit" | "manual-cancel";
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    durationMs: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    noOutputTimedOut: boolean;
  }) => void;
  let capturedArgv: string[] = [];
  let spawned = false;
  let settled = false;
  const waitPromise = new Promise<Parameters<typeof resolveWait>[0]>((resolve) => {
    resolveWait = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
  });
  const cancel = vi.fn((reason?: "manual-cancel") => {
    resolveWait({
      reason: reason ?? "manual-cancel",
      exitCode: null,
      exitSignal: "SIGTERM",
      durationMs: 12,
      stdout: "",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    });
  });

  return {
    spawnImpl: (input: { argv?: string[] }) => {
      spawned = true;
      capturedArgv = input.argv ?? [];
      return Promise.resolve({
        runId: "sup-e2e-run",
        pid: 2468,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () => waitPromise,
        cancel,
      });
    },
    cancel,
    isSpawned: () => spawned,
    argv: () => capturedArgv,
    finishExit: (stdout: string, opts: { exitCode?: number; stderr?: string } = {}) => {
      resolveWait({
        reason: "exit",
        exitCode: opts.exitCode ?? 0,
        exitSignal: null,
        durationMs: 25,
        stdout,
        stderr: opts.stderr ?? "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    },
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  hoisted.supervisorSpawnMock.mockReset();
  (await loadCliActiveRuns())?.__testing.reset();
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

afterEach(async () => {
  for (const service of openServices.splice(0)) {
    service.stop();
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  (await loadCliActiveRuns())?.__testing.reset();
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  setProvidersDbPathForTests(null);
  resetModelFallbackFixture();
});

describe("command-line operator stop end-to-end through agent ingress and session-input service", () => {
  it("stops a running claude-cli turn for the operator and resumes with stopped-turn context", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const sessionId = "session-e2e-cli-stop";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      const turn1Subproc = createDeferredManagedRun();
      const turn2Subproc = createDeferredManagedRun();
      const turn3Subproc = createDeferredManagedRun();
      hoisted.supervisorSpawnMock
        .mockImplementationOnce(turn1Subproc.spawnImpl)
        .mockImplementationOnce(turn2Subproc.spawnImpl)
        .mockImplementationOnce(turn3Subproc.spawnImpl);

      const db = new DatabaseSync(":memory:");
      openDbs.push(db);
      migratePlayerOneDb(db);
      const queueStore = createSessionInputQueueStore(db);
      const service = createSessionInputDeliveryService({
        store: queueStore,
        logger: { debug: () => {}, info: () => {}, warn: () => {} },
        pollMs: 50,
        hasPersisted: () => false,
        trySteer: () => false,
        runTurn: async (item, _signal, onDispatchStart) => {
          onDispatchStart();
          const text = item.payload.input.text;
          await agentCommandFromIngress(
            {
              message: text,
              sessionKey: item.sessionKey,
              runId: item.payload.runDispatchId ?? item.deliveryId,
              clientMessageId: item.idempotencyKey,
              inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
              senderIsOwner: true,
              ownerAuthoritySource: "connection",
              allowModelOverride: false,
              allowCliOperatorStop: true,
            },
            runtime,
          );
        },
        appendFailureNotice: () => Promise.resolve(),
        ...(activeRuns
          ? {
              isOperatorsOwnChat: (key: string) => key === sessionKey,
              inspectCliTurn: (key: string) => activeRuns.inspectCliTurnForSession(key, "claude-cli"),
              stopCliTurn: activeRuns.stopCliRunForSession,
              subscribeCliTurnState: activeRuns.onCliRunStateChange,
            }
          : {}),
      });
      openServices.push(service);
      service.start();

      const turn1Events: AgentEventPayload[] = [];
      const stopEvents = onAgentEvent((evt) => {
        if (evt.runId === "run-e2e-turn-1") {
          turn1Events.push(evt);
        }
      });

      const turn1Promise = agentCommandFromIngress(
        {
          message: "Draft the full quarterly report",
          sessionKey,
          runId: "run-e2e-turn-1",
          clientMessageId: "cmid-stop-1",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
          allowCliOperatorStop: true,
        },
        runtime,
      );

      let turn1Sid = "";
      try {
        await waitFor(() => turn1Subproc.isSpawned());

        const turn1Argv = turn1Subproc.argv();
        const sidIndex = turn1Argv.indexOf("--session-id");
        turn1Sid = sidIndex >= 0 ? (turn1Argv[sidIndex + 1] ?? "") : "";
        expect(turn1Sid.length).toBeGreaterThan(0);

        // Before Claude writes its session file, Turn 1 must stay unresumable.
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (activeRuns) {
          expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");
        }

        // Once Claude writes a user record to its session file, Turn 1 saves the id and becomes stoppable.
        writeClaudeProofSessionFile(home, turn1Sid);
        if (activeRuns) {
          await waitFor(() => activeRuns.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
        }

        // Session id must already be saved in the session store before Turn 1 finishes.
        const midStore = loadSessionStore(storePath, "test");
        expect(midStore[sessionKey]?.cliSessionIds?.["claude-cli"]).toBe(turn1Sid);
        expect(midStore[sessionKey]?.cliSessionMarks?.["claude-cli"]).toBe(turn1Sid);

        // Operator writes Turn 2 while Turn 1 is still running -> service.ts stops Turn 1.
        service.enqueueComposerMessage({
          delivery: {
            sessionKey,
            idempotencyKey: "cmid-stop-2",
            input: { kind: "user", text: "Actually, summarize only section 2." },
          },
          steerMode: "interrupt",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          operatorConnection: true,
          composerAuthor: { ownerAuthority: true },
        });

        await turn1Promise;
        expect(turn1Subproc.cancel).toHaveBeenCalledWith("manual-cancel");
        expect(turn1Events.some((e) => e.stream === "lifecycle" && e.data?.phase === "error")).toBe(false);
        expect(
          turn1Events.some(
            (e) =>
              e.stream === "lifecycle" &&
              e.data?.phase === "end" &&
              e.data?.aborted === true &&
              e.data?.abortReason === "superseded",
          ),
        ).toBe(true);

        // Turn 2 launches automatically and resumes turn1Sid with --model opus + stopped-turn context.
        await waitFor(() => turn2Subproc.isSpawned());
        const turn2Argv = turn2Subproc.argv();
        expect(turn2Argv).toContain("--resume");
        expect(turn2Argv[turn2Argv.indexOf("--resume") + 1]).toBe(turn1Sid);
        expect(turn2Argv).toContain("--model");
        expect(turn2Argv[turn2Argv.indexOf("--model") + 1]).toBe("opus");
        const turn2Prompt = turn2Argv.at(-1) ?? "";
        expect(turn2Prompt).toContain("[Previous turn stopped by the operator's new message]");
        expect(turn2Prompt).toContain("Draft the full quarterly report");
        expect(turn2Prompt).toContain("Actually, summarize only section 2.");

        turn2Subproc.finishExit(JSON.stringify({ message: "Section 2 summary.", session_id: turn1Sid }));
        await service.waitForIdle();

        // Turn 3 must NOT re-receive the already-consumed stopped-turn context.
        const turn3Promise = agentCommandFromIngress(
          {
            message: "Thanks!",
            sessionKey,
            runId: "run-e2e-turn-3",
            clientMessageId: "cmid-stop-3",
            inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            allowModelOverride: false,
          },
          runtime,
        );
        await waitFor(() => turn3Subproc.isSpawned());
        expect(turn3Subproc.argv().at(-1) ?? "").not.toContain("[Previous turn stopped by the operator's new message]");
        turn3Subproc.finishExit(JSON.stringify({ message: "You are welcome.", session_id: turn1Sid }));
        await turn3Promise;
      } finally {
        stopEvents();
        turn1Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        turn2Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        turn3Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        await turn1Promise.catch(() => undefined);
      }

      const persistedStore = loadSessionStore(storePath, "test");
      const sessionFile = persistedStore[sessionKey]?.sessionFile;
      expect(sessionFile).toBeTruthy();

      const messages = readSessionMessages(sessionId, storePath, sessionFile);
      expect(messages).toHaveLength(6);
      expect(messages).toMatchObject([
        { role: "user", content: "Draft the full quarterly report", __playerOne: { clientMessageId: "cmid-stop-1" } },
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
        },
        {
          role: "user",
          content: "Actually, summarize only section 2.",
          __playerOne: { clientMessageId: "cmid-stop-2" },
        },
        { role: "assistant", content: [{ type: "text", text: "Section 2 summary." }] },
        { role: "user", content: "Thanks!", __playerOne: { clientMessageId: "cmid-stop-3" } },
        { role: "assistant", content: [{ type: "text", text: "You are welcome." }] },
      ]);
    });
  });

  it("lets Turn 1 finish before session-file proof exists and stops resumed Turn 2 immediately", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const sessionId = "session-e2e-cli-before-proof";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      const turn1Subproc = createDeferredManagedRun();
      const turn2Subproc = createDeferredManagedRun();
      const turn3Subproc = createDeferredManagedRun();
      hoisted.supervisorSpawnMock
        .mockImplementationOnce(turn1Subproc.spawnImpl)
        .mockImplementationOnce(turn2Subproc.spawnImpl)
        .mockImplementationOnce(turn3Subproc.spawnImpl);

      const db = new DatabaseSync(":memory:");
      openDbs.push(db);
      migratePlayerOneDb(db);
      const queueStore = createSessionInputQueueStore(db);
      const service = createSessionInputDeliveryService({
        store: queueStore,
        logger: { debug: () => {}, info: () => {}, warn: () => {} },
        pollMs: 50,
        hasPersisted: () => false,
        trySteer: () => false,
        runTurn: async (item, _signal, onDispatchStart) => {
          onDispatchStart();
          const text = item.payload.input.text;
          await agentCommandFromIngress(
            {
              message: text,
              sessionKey: item.sessionKey,
              runId: item.payload.runDispatchId ?? item.deliveryId,
              clientMessageId: item.idempotencyKey,
              inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
              senderIsOwner: true,
              ownerAuthoritySource: "connection",
              allowModelOverride: false,
              allowCliOperatorStop: true,
            },
            runtime,
          );
        },
        appendFailureNotice: () => Promise.resolve(),
        ...(activeRuns
          ? {
              isOperatorsOwnChat: (key: string) => key === sessionKey,
              inspectCliTurn: (key: string) => activeRuns.inspectCliTurnForSession(key, "claude-cli"),
              stopCliTurn: activeRuns.stopCliRunForSession,
              subscribeCliTurnState: activeRuns.onCliRunStateChange,
            }
          : {}),
      });
      openServices.push(service);
      service.start();

      const turn1Promise = agentCommandFromIngress(
        {
          message: "Opening request before proof",
          sessionKey,
          runId: "run-before-proof-1",
          clientMessageId: "cmid-before-proof-1",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
          allowCliOperatorStop: true,
        },
        runtime,
      );

      let turn1Sid = "";
      try {
        await waitFor(() => turn1Subproc.isSpawned());
        const turn1Argv = turn1Subproc.argv();
        turn1Sid = turn1Argv[turn1Argv.indexOf("--session-id") + 1] ?? "";
        expect(turn1Sid.length).toBeGreaterThan(0);

        // No session file exists yet -> operator message waits with `after_reply` instead of stopping Turn 1.
        service.enqueueComposerMessage({
          delivery: {
            sessionKey,
            idempotencyKey: "cmid-before-proof-2",
            input: { kind: "user", text: "Follow-up while Turn 1 has no proof" },
          },
          steerMode: "interrupt",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          operatorConnection: true,
          composerAuthor: { ownerAuthority: true },
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(turn1Subproc.cancel).not.toHaveBeenCalled();
        expect(service.getComposerQueueSnapshot(sessionKey).cliWaitReason).toBe("after_reply");

        // Turn 1 finishes cleanly and persists turn1Sid.
        turn1Subproc.finishExit(JSON.stringify({ message: "Turn 1 complete.", session_id: turn1Sid }));
        await turn1Promise;

        // Turn 2 automatically runs, resumes turn1Sid, and IS immediately stoppable without polling disk.
        await waitFor(() => turn2Subproc.isSpawned());
        expect(turn2Subproc.argv()).toContain("--resume");
        expect(turn2Subproc.argv()).toContain(turn1Sid);
        if (activeRuns) {
          await waitFor(() => activeRuns.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
        }

        service.enqueueComposerMessage({
          delivery: {
            sessionKey,
            idempotencyKey: "cmid-before-proof-3",
            input: { kind: "user", text: "Stop Turn 2 and answer this instead" },
          },
          steerMode: "interrupt",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          operatorConnection: true,
          composerAuthor: { ownerAuthority: true },
        });

        await waitFor(() => turn3Subproc.isSpawned());
        expect(turn2Subproc.cancel).toHaveBeenCalledWith("manual-cancel");
        expect(turn3Subproc.argv()).toContain("--resume");
        expect(turn3Subproc.argv()).toContain(turn1Sid);
        expect(turn3Subproc.argv().at(-1) ?? "").toContain("[Previous turn stopped by the operator's new message]");
        expect(turn3Subproc.argv().at(-1) ?? "").toContain("Follow-up while Turn 1 has no proof");

        turn3Subproc.finishExit(JSON.stringify({ message: "Turn 3 answer.", session_id: turn1Sid }));
        await service.waitForIdle();
      } finally {
        turn1Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        turn2Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        turn3Subproc.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
        await turn1Promise.catch(() => undefined);
      }

      const persistedStore = loadSessionStore(storePath, "test");
      expect(persistedStore[sessionKey]?.cliSessionIds?.["claude-cli"]).toBe(turn1Sid);
    });
  });

  it("identifies operator own chats and serialized CLI queue keys accurately in gateway helpers", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      writeSessionStoreSeed(storePath, {
        "agent:main:main": {
          sessionId: "sid-own",
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
        "agent:main:webchat:direct": {
          sessionId: "sid-direct",
          updatedAt: Date.now(),
          messageOrigin: "operator",
          modelProvider: "codex-cli",
          model: "gpt-5.2-codex",
        },
        "agent:main:webchat:api-origin": {
          sessionId: "sid-api",
          updatedAt: Date.now(),
          messageOrigin: "api",
        },
        "agent:main:slack:group:team": {
          sessionId: "sid-group",
          updatedAt: Date.now(),
          chatType: "group",
        },
        "agent:main:webchat:origin-group": {
          sessionId: "sid-origin-group",
          updatedAt: Date.now(),
          origin: { chatType: "group" },
        },
        "agent:main:webchat:origin-channel": {
          sessionId: "sid-origin-channel",
          updatedAt: Date.now(),
          origin: { chatType: "channel" },
        },
        "agent:main:subagent:worker-1": {
          sessionId: "sid-sub",
          updatedAt: Date.now(),
        },
        "agent:main:cron:nightly": {
          sessionId: "sid-cron",
          updatedAt: Date.now(),
        },
      });
      mockCliConfig(home, storePath);

      expect(typeof gatewaySessionInputTesting.isOperatorsOwnChat).toBe("function");
      expect(typeof gatewaySessionInputTesting.resolveSessionCliQueueKey).toBe("function");
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:main")).toBe(true);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:webchat:direct")).toBe(true);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:webchat:api-origin")).toBe(false);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:slack:group:team")).toBe(false);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:webchat:origin-group")).toBe(false);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:webchat:origin-channel")).toBe(false);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:subagent:worker-1")).toBe(false);
      expect(gatewaySessionInputTesting.isOperatorsOwnChat("agent:main:cron:nightly")).toBe(false);

      expect(gatewaySessionInputTesting.resolveSessionCliQueueKey("agent:main:main")).toBe("claude-cli");
      expect(gatewaySessionInputTesting.resolveSessionCliQueueKey("agent:main:webchat:direct")).toBe("codex-cli");
    });
  });

  it("does not write an early CLI session id onto a chat that was reset before spawn", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId: "session-before-reset",
          updatedAt: 1_000,
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      const turnSubproc = createDeferredManagedRun();
      hoisted.supervisorSpawnMock.mockImplementationOnce(async (input: { argv?: string[] }) => {
        await mutateSessionStoreEntry({
          storePath,
          sessionKey,
          mutate: () => ({
            sessionId: "session-after-reset",
            updatedAt: 2_000,
            providerOverride: "claude-cli",
            modelOverride: "opus",
          }),
        });
        return turnSubproc.spawnImpl(input);
      });

      const turnPromise = agentCommandFromIngress(
        {
          message: "Work started before reset",
          sessionKey,
          runId: "run-reset-guard",
          clientMessageId: "cmid-reset-guard",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
          allowCliOperatorStop: true,
        },
        runtime,
      );

      try {
        await waitFor(() => turnSubproc.isSpawned());
        const sid = turnSubproc.argv()[turnSubproc.argv().indexOf("--session-id") + 1] ?? "";
        writeClaudeProofSessionFile(home, sid);
        await new Promise((resolve) => setTimeout(resolve, 90));

        const midStore = loadSessionStore(storePath, "test");
        expect(midStore[sessionKey]?.sessionId).toBe("session-after-reset");
        expect(midStore[sessionKey]?.cliSessionIds).toBeUndefined();
        expect(midStore[sessionKey]?.cliSessionMarks).toBeUndefined();
        expect(midStore[sessionKey]?.updatedAt).toBe(2_000);
        if (activeRuns) {
          expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");
        }

        turnSubproc.finishExit(JSON.stringify({ message: "Done after reset", session_id: "stale-sid" }));
        await turnPromise;
      } finally {
        turnSubproc.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
        await turnPromise.catch(() => undefined);
      }

      const finalStore = loadSessionStore(storePath, "test");
      expect(finalStore[sessionKey]?.sessionId).toBe("session-after-reset");
      expect(finalStore[sessionKey]?.cliSessionIds).toBeUndefined();
      expect(finalStore[sessionKey]?.cliSessionMarks).toBeUndefined();
      expect(finalStore[sessionKey]?.updatedAt).toBe(2_000);
    });
  });

  it("does not recreate a deleted chat row during early CLI session id save", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId: "session-before-delete",
          updatedAt: 1_000,
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      const turnSubproc = createDeferredManagedRun();
      hoisted.supervisorSpawnMock.mockImplementationOnce(async (input: { argv?: string[] }) => {
        await deleteSessionStoreEntries({
          storePath,
          sessionKeys: [sessionKey],
        });
        return turnSubproc.spawnImpl(input);
      });

      const turnPromise = agentCommandFromIngress(
        {
          message: "Work started before delete",
          sessionKey,
          runId: "run-delete-guard",
          clientMessageId: "cmid-delete-guard",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
          allowCliOperatorStop: true,
        },
        runtime,
      );

      try {
        await waitFor(() => turnSubproc.isSpawned());
        const sid = turnSubproc.argv()[turnSubproc.argv().indexOf("--session-id") + 1] ?? "";
        writeClaudeProofSessionFile(home, sid);
        await new Promise((resolve) => setTimeout(resolve, 90));

        const midStore = loadSessionStore(storePath, "test");
        expect(midStore[sessionKey]).toBeUndefined();
        if (activeRuns) {
          expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");
        }

        turnSubproc.finishExit(JSON.stringify({ message: "Done after delete", session_id: "stale-sid" }));
        await turnPromise;
      } finally {
        turnSubproc.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
        await turnPromise.catch(() => undefined);
      }

      const finalStore = loadSessionStore(storePath, "test");
      expect(finalStore[sessionKey]).toBeUndefined();
    });
  });

  it("writes transcript, interrupted marker, and stopped-turn note before releasing the stopped CLI run", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const sessionId = "session-aftermath-order";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      const turnSubproc = createDeferredManagedRun();
      hoisted.supervisorSpawnMock.mockImplementationOnce(turnSubproc.spawnImpl);

      let messagesAtRelease: unknown[] = [];
      let stoppedNoteAtRelease: unknown;
      let sawStarted = false;
      let sawRelease = false;
      const unsubscribe = activeRuns?.onCliRunStateChange((changedKey) => {
        if (changedKey !== sessionKey || sawRelease) {
          return;
        }
        const kind = activeRuns.inspectCliTurnForSession(sessionKey).kind;
        if (kind !== "none") {
          sawStarted = true;
          return;
        }
        if (sawStarted) {
          sawRelease = true;
          const storeNow = loadSessionStore(storePath, "test");
          messagesAtRelease = readSessionMessages(sessionId, storePath, storeNow[sessionKey]?.sessionFile);
          stoppedNoteAtRelease = activeRuns.peekStoppedCliTurn(sessionKey);
        }
      });

      const turnPromise = agentCommandFromIngress(
        {
          message: "Long turn stopped before release",
          sessionKey,
          runId: "run-aftermath-order-1",
          clientMessageId: "cmid-aftermath-1",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
          allowCliOperatorStop: true,
        },
        runtime,
      );

      try {
        await waitFor(() => turnSubproc.isSpawned());
        expect(activeRuns).not.toBeNull();
        if (!activeRuns) {
          return;
        }
        const sid = turnSubproc.argv()[turnSubproc.argv().indexOf("--session-id") + 1] ?? "";
        writeClaudeProofSessionFile(home, sid);
        await waitFor(() => activeRuns.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
        expect(activeRuns.stopCliRunForSession(sessionKey, "run-aftermath-order-1")).toBe(true);
        await turnPromise;
      } finally {
        unsubscribe?.();
        turnSubproc.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
        await turnPromise.catch(() => undefined);
      }

      expect(sawRelease).toBe(true);
      expect(messagesAtRelease).toHaveLength(2);
      expect(messagesAtRelease).toMatchObject([
        { role: "user", content: "Long turn stopped before release" },
        {
          role: "assistant",
          content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
        },
      ]);
      expect(stoppedNoteAtRelease).toMatchObject({
        sessionId,
        promptSummary: "Long turn stopped before release",
        provider: "claude-cli",
      });
    });
  });

  it("does not inject a previous chat's stopped-turn note after the chat is reset to a new sessionId", async () => {
    const activeRuns = await loadCliActiveRuns();
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId: "session-new-after-reset",
          updatedAt: Date.now(),
          providerOverride: "claude-cli",
          modelOverride: "opus",
        },
      });
      mockCliConfig(home, storePath);

      activeRuns?.recordStoppedCliTurn(sessionKey, {
        sessionId: "session-old-before-reset",
        promptSummary: "Secret topic from the previous chat",
        provider: "claude-cli",
        stoppedAt: Date.now(),
      });

      const newChatTurn = createDeferredManagedRun();
      hoisted.supervisorSpawnMock.mockImplementationOnce(newChatTurn.spawnImpl);

      const turnPromise = agentCommandFromIngress(
        {
          message: "Start fresh topic",
          sessionKey,
          runId: "run-new-chat-after-reset",
          clientMessageId: "cmid-new-chat",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          allowModelOverride: false,
        },
        runtime,
      );

      try {
        await waitFor(() => newChatTurn.isSpawned());
        const prompt = newChatTurn.argv().at(-1) ?? "";
        expect(prompt).not.toContain("[Previous turn stopped by the operator's new message]");
        expect(prompt).not.toContain("Secret topic from the previous chat");
        newChatTurn.finishExit(JSON.stringify({ message: "Fresh reply", session_id: "fresh-chat-sid" }));
        await turnPromise;
      } finally {
        newChatTurn.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
        await turnPromise.catch(() => undefined);
      }

      expect(activeRuns?.peekStoppedCliTurn(sessionKey)).toBeUndefined();
    });
  });
});
