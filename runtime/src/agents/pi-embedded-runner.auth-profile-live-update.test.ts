import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddedRunAttemptResult } from "./pi-embedded-runner/run/types.js";
import { KNOWN_PROVIDERS } from "./providers/known-providers.js";

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();
const prepareNonCopilotRuntimeAuthMock = vi.fn(async (_params: unknown) => undefined);
const resolveContextEngineMock = vi.fn(async () => ({
  dispose: async () => undefined,
}));
const runtimeApiKeys = new Map<string, string>();
const setRuntimeApiKeyMock = vi.fn((provider: string, apiKey: string) => {
  runtimeApiKeys.set(provider, apiKey);
});

function installRunEmbeddedMocks(): void {
  vi.doMock("../plugins/hook-runner-global.js", () => ({
    getGlobalHookRunner: vi.fn(() => undefined),
  }));
  vi.doMock("../context-engine/index.js", () => ({
    ensureContextEnginesInitialized: vi.fn(),
    resolveContextEngine: resolveContextEngineMock,
  }));
  vi.doMock("./runtime-plugins.js", () => ({
    ensureRuntimePluginsLoaded: vi.fn(),
  }));
  vi.doMock("./pi-embedded-runner/model.js", () => ({
    resolveModelAsync: async (provider: string, modelId: string) => ({
      model: {
        id: modelId,
        name: modelId,
        // Anthropic's own wire and address: an OAuth sign-in goes nowhere else (sign-in-destination.ts).
        api: "anthropic-messages",
        provider,
        baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16_000,
        maxTokens: 2048,
      },
      error: undefined,
      authStorage: {
        setRuntimeApiKey: setRuntimeApiKeyMock, // secret-scan-ok: fake test setter
      },
      modelRegistry: {},
    }),
  }));
  vi.doMock("./pi-embedded-runner/run/attempt.js", () => ({
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  }));
  vi.doMock("../plugins/provider-runtime.js", () => ({
    formatProviderAuthProfileApiKeyWithPlugin: vi.fn(() => undefined),
    prepareProviderExtraParams: vi.fn(() => undefined),
    prepareProviderRuntimeAuth: async (params: { provider: string }) => await prepareNonCopilotRuntimeAuthMock(params),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    resolveProviderMessagesForward: vi.fn(() => undefined),
    wrapProviderStreamFn: vi.fn(() => undefined),
  }));
  vi.doMock("./models-config.js", () => ({
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  }));
}

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let refreshOAuthProfileWithLock: typeof import("./auth-profiles/profiles.js").refreshOAuthProfileWithLock;
let resetRuntimeCredentialUpdates: () => void;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  vi.resetModules();
  installRunEmbeddedMocks();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  ({ refreshOAuthProfileWithLock } = await import("./auth-profiles/profiles.js"));
  const runtimeCredentialUpdates = await import("./auth-profiles/runtime-credential-updates.js");
  // oxlint-disable-next-line typescript/unbound-method -- a `__testing` handle on a module object, not a method with a receiver.
  resetRuntimeCredentialUpdates = runtimeCredentialUpdates.__testing.reset;
});

beforeEach(() => {
  runEmbeddedAttemptMock.mockReset();
  runEmbeddedAttemptMock.mockImplementation(async () => {
    throw new Error("unexpected extra runEmbeddedAttempt call");
  });
  prepareNonCopilotRuntimeAuthMock.mockReset();
  prepareNonCopilotRuntimeAuthMock.mockResolvedValue(undefined);
  resolveContextEngineMock.mockReset();
  resolveContextEngineMock.mockResolvedValue({ dispose: async () => undefined });
  runtimeApiKeys.clear();
  setRuntimeApiKeyMock.mockClear();
  resetRuntimeCredentialUpdates();
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
});

const baseUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function buildAssistant(overrides: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "anthropic",
    model: "mock-1",
    usage: baseUsage,
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<EmbeddedRunAttemptResult>): EmbeddedRunAttemptResult {
  return {
    aborted: false,
    timedOut: false,
    timedOutDuringCompaction: false,
    promptError: null,
    sessionIdUsed: "session:test",
    systemPromptReport: undefined,
    messagesSnapshot: [],
    assistantTexts: [],
    toolMetas: [],
    lastAssistant: undefined,
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    cloudCodeAssistFormatError: false,
    ...overrides,
  };
}

function successfulAttempt(): EmbeddedRunAttemptResult {
  return makeAttempt({
    assistantTexts: ["ok"],
    lastAssistant: buildAssistant({
      content: [{ type: "text", text: "ok" }],
    }),
  });
}

async function writeOAuthAuthStore(agentDir: string): Promise<void> {
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "anthropic:primary": {
          type: "oauth",
          provider: "anthropic",
          access: "old-access",
          refresh: "old-refresh",
          expires: Date.now() + 60 * 60 * 1000,
        },
        "anthropic:sibling": {
          type: "oauth",
          provider: "anthropic",
          access: "sibling-old-access",
          refresh: "sibling-old-refresh",
          expires: Date.now() + 60 * 60 * 1000,
        },
      },
    }),
  );
}

async function runEmbeddedPiAgentInline(params: {
  agentDir: string;
  workspaceDir: string;
  runId: string;
}): Promise<Awaited<ReturnType<typeof runEmbeddedPiAgent>>> {
  return await runEmbeddedPiAgent({
    sessionId: "session:test",
    sessionKey: `agent:test:${params.runId}`,
    sessionFile: path.join(params.workspaceDir, "session.jsonl"),
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    config: {},
    prompt: "hello",
    provider: "anthropic",
    model: "mock-1",
    authProfileId: "anthropic:primary",
    authProfileIdSource: "auto",
    timeoutMs: 5_000,
    runId: params.runId,
    enqueue: async (task) => await task(),
  });
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function waitForSignalOrRunEnd(
  signal: Promise<void>,
  runPromise: Promise<unknown>,
  label: string,
): Promise<void> {
  const first = await Promise.race([
    signal.then(() => ({ kind: "signal" as const })),
    runPromise.then(
      () => ({ kind: "fulfilled" as const }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    ),
  ]);
  if (first.kind === "rejected") {
    throw first.error;
  }
  if (first.kind === "fulfilled") {
    throw new Error(`Embedded run completed before ${label}`);
  }
}

async function refreshProfile(params: {
  agentDir: string;
  profileId: "anthropic:primary" | "anthropic:sibling";
  access: string;
}): Promise<void> {
  const result = await refreshOAuthProfileWithLock({
    profileId: params.profileId,
    provider: "anthropic",
    agentDir: params.agentDir,
    exchange: async () => ({
      access: params.access,
      refresh: `${params.access}-refresh`,
      expires: Date.now() + 2 * 60 * 60 * 1000,
    }),
  });
  expect(result.status).toBe("updated");
}

describe("embedded OAuth credential live updates", () => {
  it("updates only the active profile while an attempt is in flight", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-workspace-"));
    const attemptStarted = createDeferred();
    const releaseAttempt = createDeferred();
    let runPromise: ReturnType<typeof runEmbeddedPiAgentInline> | undefined;

    try {
      await writeOAuthAuthStore(agentDir);
      runEmbeddedAttemptMock.mockImplementationOnce(async () => {
        attemptStarted.resolve();
        await releaseAttempt.promise;
        expect(runtimeApiKeys.get("anthropic")).toBe("fresh-access");
        return successfulAttempt();
      });

      runPromise = runEmbeddedPiAgentInline({
        agentDir,
        workspaceDir,
        runId: "run-live-update",
      });
      await waitForSignalOrRunEnd(attemptStarted.promise, runPromise, "the attempt started");
      expect(runtimeApiKeys.get("anthropic")).toBe("old-access");

      const callsBeforeSiblingRefresh = setRuntimeApiKeyMock.mock.calls.length;
      await refreshProfile({
        agentDir,
        profileId: "anthropic:sibling",
        access: "sibling-fresh-access",
      });
      expect(runtimeApiKeys.get("anthropic")).toBe("old-access");
      expect(setRuntimeApiKeyMock).toHaveBeenCalledTimes(callsBeforeSiblingRefresh);

      await refreshProfile({
        agentDir,
        profileId: "anthropic:primary",
        access: "fresh-access",
      });
      expect(runtimeApiKeys.get("anthropic")).toBe("fresh-access");

      releaseAttempt.resolve();
      await runPromise;
      expect(runEmbeddedAttemptMock).toHaveBeenCalledOnce();
    } finally {
      releaseAttempt.resolve();
      await runPromise?.catch(() => undefined);
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("does not overwrite a refresh that lands during initial auth preparation", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-workspace-"));
    const preparationStarted = createDeferred();
    const releasePreparation = createDeferred();
    let runPromise: ReturnType<typeof runEmbeddedPiAgentInline> | undefined;

    try {
      await writeOAuthAuthStore(agentDir);
      prepareNonCopilotRuntimeAuthMock.mockImplementationOnce(async () => {
        preparationStarted.resolve();
        await releasePreparation.promise;
        return undefined;
      });
      runEmbeddedAttemptMock.mockImplementationOnce(async () => {
        expect(runtimeApiKeys.get("anthropic")).toBe("fresh-during-setup");
        return successfulAttempt();
      });

      runPromise = runEmbeddedPiAgentInline({
        agentDir,
        workspaceDir,
        runId: "run-setup-race",
      });
      await waitForSignalOrRunEnd(preparationStarted.promise, runPromise, "runtime auth preparation started");

      await refreshProfile({
        agentDir,
        profileId: "anthropic:primary",
        access: "fresh-during-setup",
      });
      releasePreparation.resolve();
      await runPromise;

      expect(runtimeApiKeys.get("anthropic")).toBe("fresh-during-setup");
      expect(runEmbeddedAttemptMock).toHaveBeenCalledOnce();
    } finally {
      releasePreparation.resolve();
      await runPromise?.catch(() => undefined);
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("unsubscribes before a rejecting context-engine dispose", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-live-auth-workspace-"));

    try {
      await writeOAuthAuthStore(agentDir);
      resolveContextEngineMock.mockResolvedValueOnce({
        dispose: async () => {
          throw new Error("dispose failed");
        },
      });
      runEmbeddedAttemptMock.mockResolvedValueOnce(successfulAttempt());

      await expect(
        runEmbeddedPiAgentInline({
          agentDir,
          workspaceDir,
          runId: "run-dispose-cleanup",
        }),
      ).rejects.toThrow("dispose failed");

      const callsAfterRun = setRuntimeApiKeyMock.mock.calls.length;
      await refreshProfile({
        agentDir,
        profileId: "anthropic:primary",
        access: "after-dispose-access",
      });
      expect(setRuntimeApiKeyMock).toHaveBeenCalledTimes(callsAfterRun);
    } finally {
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
