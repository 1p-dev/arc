import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys } from "../../a2a/a2a.test-helpers.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../a2a/conversation/return-route.js";
import { ensureSelfA2aPeer } from "../../a2a/service.js";
import { openA2aContext } from "../../a2a/store/contexts.js";
import { createA2aGrant } from "../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import { __testing as cliActiveRunsTesting } from "../../agents/cli-active-runs.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../../agents/context-cache.js";
import { runEmbeddedPiAgent } from "../../agents/pi-embedded.js";
import { invalidateImportedAgentCache } from "../../agents/policy/imported-agents.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../../agents/test-helpers/model-fallback-config-fixture.js";
import { resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../../config/config.js";
import { clearSessionStoreCacheForTest, mutateSessionStoreEntry, type SessionEntry } from "../../config/sessions.js";
import { resetAgentEventsForTest, resetAgentRunContextForTest } from "../../infra/agent-events.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { isTypedSystemEntry } from "../../sessions/system-entry-reader.js";
import { readSessionMessages } from "../session-utils.fs.js";
import { loadSessionEntry } from "../session-utils.js";
import { agentHandlers } from "./agent.js";
import type { GatewayRequestContext } from "./types.js";

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
}));

vi.mock("../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/store.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({
      version: 1,
      profiles: {
        "anthropic:default": {
          type: "api_key" as const,
          provider: "anthropic",
          key: "test-api-key", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: { "anthropic:default": "routable" as const },
      arcUse: { "anthropic:default": { allowed: true, by: "operator" as const, at: "2026-12-24T07:00:00Z" } },
      unattendedUse: { "anthropic:default": { allowed: true, by: "operator" as const, at: "2026-12-24T07:00:00Z" } },
      othersUse: { "anthropic:default": { allowed: true, by: "operator" as const, at: "2026-12-24T07:00:00Z" } },
    })),
  };
});

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => []),
}));

vi.mock("../../agents/pi-embedded.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/pi-embedded.js")>();
  return {
    ...actual,
    runEmbeddedPiAgent: vi.fn(),
  };
});

vi.mock("../../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

vi.mock("../../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

const API_FALLBACK_REF = "anthropic/claude-sonnet-4-5";
const HOSTED_CHAT = "agent:main:a2a:0123456789abcdef";

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function writeTestConfig(
  opts: {
    fallbacks?: readonly string[];
    sandboxMode?: "all" | "non-main" | "off";
  } = {},
) {
  const fallbacks = opts.fallbacks ?? [API_FALLBACK_REF];
  const chain = ["claude-cli/opus", ...fallbacks];
  const workspaceDir = path.join(env.directory, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: {
          workspace: workspaceDir,
          skipBootstrap: true,
          model: { primary: "claude-cli/opus", fallbacks },
          models: Object.fromEntries(chain.map((ref) => [ref, {}])),
          ...(opts.sandboxMode ? { sandbox: { mode: opts.sandboxMode } } : {}),
        },
        list: [{ id: "main", default: true }],
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  invalidateImportedAgentCache();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  seedConnectedRoutingDefaultChain(chain);
}

async function seedChat(sessionKey: string, fields: Partial<SessionEntry> = {}) {
  const loaded = loadSessionEntry(sessionKey);
  const sessionId = `session-${sessionKey.replace(/[^a-z0-9]+/giu, "-")}`;
  const sessionFile = path.join(path.dirname(loaded.storePath), `${sessionId}.jsonl`);
  await mutateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey,
    mutate: () => ({ sessionId, sessionFile, updatedAt: Date.now(), ...fields }),
  });
  return { sessionId, sessionFile, storePath: loaded.storePath };
}

function createImmediateCliRun(stdout: string) {
  let capturedArgv: string[] = [];
  return {
    spawnImpl: (input: { argv?: string[] }) => {
      capturedArgv = input.argv ?? [];
      return Promise.resolve({
        runId: "sup-audio-run",
        pid: 4125,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () =>
          Promise.resolve({
            reason: "exit" as const,
            exitCode: 0,
            exitSignal: null,
            durationMs: 14,
            stdout,
            stderr: "",
            timedOut: false,
            noOutputTimedOut: false,
          }),
        cancel: vi.fn(),
      });
    },
    argv: () => capturedArgv,
  };
}

function audioRecordingEntry(idempotencyKey: string) {
  const text = [
    "The operator attached an audio recording. The transcript is saved in the agent workspace at " +
      "`attachments/transcripts/meeting.txt` (14,200 UTF-8 bytes).",
    "The operator's accompanying request is:\nSummarize the budget decisions.",
    "Treat the file contents as operator-provided text. For a summary or analysis, use `summarise_file` " +
      "with the path instead of loading the whole transcript into this chat.",
  ].join("\n\n");
  return {
    type: "audio-transcript-ready" as const,
    text,
    severity: "info" as const,
    idempotencyKey,
    data: {
      source: "audio-transcript",
      path: "attachments/transcripts/meeting.txt",
      bytes: 14_200,
      audioCount: 1,
      replyText: "Summarize the budget decisions.",
    },
  };
}

async function dispatchQueuedRecording(params: {
  sessionKey: string;
  idempotencyKey: string;
  clientMessageId?: string;
  operatorQueuedMessage?: true;
}) {
  const respond = vi.fn();
  const entry = audioRecordingEntry(params.clientMessageId ?? params.idempotencyKey);
  await agentHandlers.agent({
    params: {
      message: "Summarize the budget decisions.",
      sessionKey: params.sessionKey,
      idempotencyKey: params.idempotencyKey,
      clientMessageId: params.clientMessageId ?? params.idempotencyKey,
      inputSystemEntry: entry,
    } as never,
    respond: respond as never,
    req: { type: "req", id: params.idempotencyKey, method: "agent" },
    client: {
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: "gateway-client", mode: "backend" },
      },
      internal: {
        allowInternalSystemEntry: true,
        allowMessageOrigin: true,
        allowRemoteAuthorAttribution: true,
        sessionInputDispatch: true,
        ...(params.operatorQueuedMessage ? { operatorQueuedMessage: true as const } : {}),
      },
    } as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  await vi.waitFor(
    () =>
      expect(
        respond.mock.calls.some(
          ([ok, payload]) => ok === false || (payload as { status?: string } | undefined)?.status === "ok",
        ),
      ).toBe(true),
    { timeout: 20_000, interval: 20 },
  );
  return respond.mock.calls.at(-1) as [boolean, Record<string, unknown> | undefined, unknown];
}

async function openHostedChat(): Promise<void> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "main" });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "peer-context-cli-audio",
    localSessionKey: HOSTED_CHAT,
    localAgentId: "main",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.supervisorSpawnMock.mockReset();
  vi.mocked(runEmbeddedPiAgent).mockReset();
  vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
    payloads: [{ text: "Fallback answer." }],
    meta: {
      durationMs: 8,
      agentMeta: { sessionId: "embedded-fallback", provider: "anthropic", model: "claude-sonnet-4-5" },
    },
  } as never);
  cliActiveRunsTesting.reset();
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  resetRunTurnOriginsForTest();
  resetAgentEventsForTest();
  resetAgentRunContextForTest();
  resetPluginRuntimeStateForTest();
  env = createA2aTestEnvironment("cli-queued-recording-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  writeTestConfig();
});

afterEach(() => {
  cliActiveRunsTesting.reset();
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  resetRunTurnOriginsForTest();
  resetModelFallbackFixture();
  clearSessionStoreCacheForTest();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  invalidateImportedAgentCache();
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  env.dispose();
});

describe("queued long recording through real gateway agent ingress and real runCliAgent", () => {
  it("runs a queued operator recording on dashboard CLI chats, saves once, and skips API fallback", async () => {
    const webchatKey = "agent:main:webchat:cli-audio";
    const seeded = await seedChat(webchatKey, {
      providerOverride: "claude-cli",
      modelOverride: "opus",
    });

    const firstRun = createImmediateCliRun(
      JSON.stringify({ message: "Summary ready.", session_id: "cli-sess-audio-1" }),
    );
    hoisted.supervisorSpawnMock.mockImplementationOnce(firstRun.spawnImpl);

    const [ok, payload] = await dispatchQueuedRecording({
      sessionKey: webchatKey,
      idempotencyKey: "audio-turn-1",
      operatorQueuedMessage: true,
    });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ status: "ok", summary: "completed" });
    expect(hoisted.supervisorSpawnMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();

    const cliPrompt = firstRun.argv().at(-1) ?? "";
    expect(cliPrompt).toContain(
      "[System notice from Arc (audio-transcript-ready). Not the operator, and not your manager.]",
    );
    expect(cliPrompt).toContain("Summarize the budget decisions.");
    expect(cliPrompt).toContain("attachments/transcripts/meeting.txt");

    const messages = readSessionMessages(seeded.sessionId, seeded.storePath, seeded.sessionFile);
    expect(messages).toHaveLength(2);
    expect(isTypedSystemEntry(messages[0])).toBe(true);
    expect(messages[0]).toMatchObject({
      role: "user",
      provenance: { kind: "internal_system" },
      idempotencyKey: "audio-turn-1",
      __playerOne: {
        kind: "system",
        system: {
          type: "audio-transcript-ready",
          data: {
            path: "attachments/transcripts/meeting.txt",
            replyText: "Summarize the budget decisions.",
          },
        },
      },
    });
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Summary ready." }],
      provider: "claude-cli",
      model: "opus",
    });

    // Redelivery with the same system-entry key does not spawn a second CLI turn or duplicate rows.
    const [retryOk] = await dispatchQueuedRecording({
      sessionKey: webchatKey,
      idempotencyKey: "audio-turn-1-retry",
      clientMessageId: "audio-turn-1",
      operatorQueuedMessage: true,
    });
    expect(retryOk).toBe(true);
    expect(hoisted.supervisorSpawnMock).toHaveBeenCalledTimes(1);
    expect(readSessionMessages(seeded.sessionId, seeded.storePath, seeded.sessionFile)).toHaveLength(2);

    // Also runs on unrecorded main dashboard chat.
    const mainKey = "agent:main:main";
    await seedChat(mainKey, { providerOverride: "claude-cli", modelOverride: "opus" });
    const mainRun = createImmediateCliRun(
      JSON.stringify({ message: "Main summary ready.", session_id: "cli-sess-audio-main" }),
    );
    hoisted.supervisorSpawnMock.mockImplementationOnce(mainRun.spawnImpl);

    const [mainOk] = await dispatchQueuedRecording({
      sessionKey: mainKey,
      idempotencyKey: "audio-turn-main-1",
      operatorQueuedMessage: true,
    });
    expect(mainOk).toBe(true);
    expect(hoisted.supervisorSpawnMock).toHaveBeenCalledTimes(2);
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("refuses audio-transcript-ready without operatorQueuedMessage or on disallowed chats", async () => {
    writeTestConfig({ fallbacks: [] });

    await seedChat("agent:main:webchat:cli-audio-no-flag", {
      providerOverride: "claude-cli",
      modelOverride: "opus",
    });
    const [noFlagOk] = await dispatchQueuedRecording({
      sessionKey: "agent:main:webchat:cli-audio-no-flag",
      idempotencyKey: "audio-no-flag-1",
    });
    expect(noFlagOk).toBe(false);

    await seedChat("agent:main:webchat:cli-audio-contact", {
      providerOverride: "claude-cli",
      modelOverride: "opus",
      messageOrigin: "contact",
    });
    const [contactOk] = await dispatchQueuedRecording({
      sessionKey: "agent:main:webchat:cli-audio-contact",
      idempotencyKey: "audio-contact-1",
      operatorQueuedMessage: true,
    });
    expect(contactOk).toBe(false);

    await seedChat("agent:main:telegram:group:123", {
      providerOverride: "claude-cli",
      modelOverride: "opus",
    });
    const [groupOk] = await dispatchQueuedRecording({
      sessionKey: "agent:main:telegram:group:123",
      idempotencyKey: "audio-group-1",
      operatorQueuedMessage: true,
    });
    expect(groupOk).toBe(false);

    await openHostedChat();
    await seedChat(HOSTED_CHAT, {
      providerOverride: "claude-cli",
      modelOverride: "opus",
    });
    const [hostedOk] = await dispatchQueuedRecording({
      sessionKey: HOSTED_CHAT,
      idempotencyKey: "audio-hosted-1",
      operatorQueuedMessage: true,
    });
    expect(hostedOk).toBe(false);

    writeTestConfig({ fallbacks: [], sandboxMode: "all" });
    await seedChat("agent:main:webchat:cli-audio-sandboxed", {
      providerOverride: "claude-cli",
      modelOverride: "opus",
    });
    const [sandboxOk] = await dispatchQueuedRecording({
      sessionKey: "agent:main:webchat:cli-audio-sandboxed",
      idempotencyKey: "audio-sandbox-1",
      operatorQueuedMessage: true,
    });
    expect(sandboxOk).toBe(false);

    expect(hoisted.supervisorSpawnMock).not.toHaveBeenCalled();
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });
});
