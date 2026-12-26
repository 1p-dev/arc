import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  clearSessionStoreCacheForTest,
  getSessionEntry,
  upsertSessionStoreEntry,
} from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { runWithModelFallback } from "../model-fallback.js";
import type { EmbeddedRunAttemptResult } from "../pi-embedded-runner/run/types.js";
import {
  createOutboundTransportStreamWrapper,
  OutboundTransportError,
  prepareOutboundStreamCall,
} from "../providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import * as poolsStore from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolvePinnedTurnAllowedProfiles } from "./payer-affinity.js";
import { placedAccountMovedAtLimit, settleSessionAccount, type SessionPlacementDeps } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore } from "./types.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();

vi.mock("../pi-embedded-runner/run/attempt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi-embedded-runner/run/attempt.js")>();
  return {
    ...actual,
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  };
});

vi.mock("../models-config.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../models-config.js")>();
  return {
    ...mod,
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  };
});

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));

vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({
    dispose: async () => undefined,
  })),
}));

vi.mock("../runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: vi.fn(),
}));

vi.mock("../pi-embedded-runner/model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: "anthropic-messages",
      provider,
      baseUrl: `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
    },
    error: undefined,
    authStorage: {
      setRuntimeApiKey: vi.fn(),
    },
    modelRegistry: {},
  }),
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
  return {
    ...actual,
    prepareProviderRuntimeAuth: vi.fn(async () => undefined),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
  };
});

const { runEmbeddedPiAgent } = await import("../pi-embedded-runner/run.js");

const A2_VIA = "anthropic:via:cliproxy:a2";
const A8_VIA = "anthropic:via:cliproxy:a8";
const DIRECT_D1 = "anthropic:default";
const OUTSIDE_DEFAULT_POOL = "anthropic:outside";
const ONLY_PICKED_G1 = "anthropic:g1-only-picked";
const OFF_G1 = "anthropic:g1-off";
const MODEL = "claude-opus-5-5";
const ROUTER_KEY = "router-client-key"; // secret-scan-ok: inert fixture

const TEST_MODEL = {
  id: MODEL,
  name: MODEL,
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
} as never;

function routerCopy(prefix: string, displayName: string): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: "anthropic",
    key: ROUTER_KEY, // secret-scan-ok: inert fixture
    accountKind: "subscription",
    metadata: { displayName },
    servedModels: [MODEL],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `claude-${prefix}.json`,
      label: "CLIProxyAPI",
    },
  };
}

function makeErrorAssistant(message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: MODEL,
    usage: {
      input: 10,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

function makeOkAssistant(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: MODEL,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeAttemptResult(
  lastAssistant: AssistantMessage,
  extra?: Partial<EmbeddedRunAttemptResult>,
): EmbeddedRunAttemptResult {
  return {
    aborted: false,
    timedOut: false,
    timedOutDuringCompaction: false,
    promptError: null,
    sessionIdUsed: "sess-t1211-removed",
    systemPromptReport: {
      source: "run",
      generatedAt: Date.now(),
      systemPrompt: { chars: 0, projectContextChars: 0, nonProjectContextChars: 0 },
      injectedWorkspaceFiles: [],
      skills: { promptChars: 0, entries: [] },
      tools: { listChars: 0, schemaChars: 0, entries: [] },
    },
    messagesSnapshot: [lastAssistant],
    assistantTexts: lastAssistant.stopReason === "stop" ? ["ok"] : [],
    toolMetas: [],
    lastAssistant,
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    cloudCodeAssistFormatError: false,
    ...extra,
  };
}

function makeStore(over: { includeA2?: boolean; includeA8?: boolean; includeD1?: boolean }): AuthProfileStore {
  const profiles: AuthProfileStore["profiles"] = {
    "cliproxy:default": {
      type: "api_key",
      provider: "cliproxy",
      key: ROUTER_KEY, // secret-scan-ok: inert fixture
    },
    [OUTSIDE_DEFAULT_POOL]: {
      type: "api_key",
      provider: "anthropic",
      key: "outside-default-key", // secret-scan-ok: inert fixture
      metadata: { displayName: "Default Pool Account" },
    },
    [ONLY_PICKED_G1]: {
      type: "api_key",
      provider: "anthropic",
      key: "only-picked-key", // secret-scan-ok: inert fixture
      metadata: { displayName: "G1 Only Picked" },
    },
    [OFF_G1]: {
      type: "api_key",
      provider: "anthropic",
      key: "off-key", // secret-scan-ok: inert fixture
      metadata: { displayName: "G1 Off" },
    },
  };
  const accountPlace: Record<string, "routable" | "not_routable"> = {
    [OUTSIDE_DEFAULT_POOL]: "routable",
    [ONLY_PICKED_G1]: "not_routable",
    [OFF_G1]: "routable",
  };
  const arcUse: NonNullable<AuthProfileStore["arcUse"]> = {
    [OUTSIDE_DEFAULT_POOL]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
    [ONLY_PICKED_G1]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
    [OFF_G1]: { allowed: false, by: "operator", at: "2026-12-10T10:00:00Z" },
  };
  if (over.includeA2 !== false) {
    profiles[A2_VIA] = routerCopy("a2", "D2 G1");
    accountPlace[A2_VIA] = "routable";
    arcUse[A2_VIA] = { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" };
  }
  if (over.includeA8) {
    profiles[A8_VIA] = routerCopy("a8", "D3 G1");
    accountPlace[A8_VIA] = "routable";
    arcUse[A8_VIA] = { allowed: true, by: "operator", at: "2026-12-11T09:00:00Z" };
  }
  if (over.includeD1 !== false) {
    profiles[DIRECT_D1] = {
      type: "api_key",
      provider: "anthropic",
      key: "direct-d1-key", // secret-scan-ok: inert fixture
      metadata: { displayName: "D1 G1" },
    };
    accountPlace[DIRECT_D1] = "routable";
    arcUse[DIRECT_D1] = { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" };
  }
  return { version: 1, profiles, accountPlace, arcUse };
}

function captureRealMissingAccountError(storeWithoutA2: AuthProfileStore): OutboundTransportError {
  try {
    prepareOutboundStreamCall(TEST_MODEL, { apiKey: ROUTER_KEY } as never, {
      store: storeWithoutA2,
      profileId: A2_VIA,
    });
  } catch (err) {
    if (err instanceof OutboundTransportError) {
      return err;
    }
    throw err;
  }
  throw new Error("Expected prepareOutboundStreamCall to throw OutboundTransportError");
}

describe("T-1211 running session moves within its pool when its account is removed or unavailable", () => {
  let tmpDir: string;
  let routingDbPath: string;
  let sessionStorePath: string;
  let sessionFile: string;
  let workspaceDir: string;
  let cfg: PlayerOneConfig;

  beforeEach(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "t1211-removed-account-"));
    routingDbPath = path.join(tmpDir, "routing.db");
    sessionStorePath = path.join(tmpDir, "sessions.json");
    sessionFile = path.join(tmpDir, "session.jsonl");
    workspaceDir = path.join(tmpDir, "workspace");
    cfg = { session: { store: sessionStorePath } };
    await fs.mkdir(workspaceDir, { recursive: true });
    closePlayerOneDb();
    clearSessionStoreCacheForTest();
    clearCliProxyConnectionHealth();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(routingDbPath);
    clearRuntimeAuthProfileStoreSnapshots();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    runEmbeddedAttemptMock.mockReset();
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function writeAuthStore(store: AuthProfileStore): Promise<void> {
    await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(store, null, 2));
    clearRuntimeAuthProfileStoreSnapshots();
  }

  it("unpinned g1 fill session moves to a8 (not Default Pool) and persists the move when a2 is removed mid-run", async () => {
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [OUTSIDE_DEFAULT_POOL],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });

    await writeAuthStore(makeStore({ includeA2: true, includeA8: false, includeD1: true }));

    const sessionKey = "agent:local-dev:subagent:a2a-de0dbaf1";
    await upsertSessionStoreEntry({
      storePath: sessionStorePath,
      sessionKey,
      entry: {
        sessionId: "sess-t1211-removed",
        updatedAt: Date.now() - 60_000,
        authProfileOverride: A2_VIA,
        authProfileOverrideSource: "auto",
        poolId: "g1",
      },
    });

    const attemptedProfiles: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      if (pid === A2_VIA) {
        // Mid-run: operator removes a2 from the router and g1 now has [a8, D1] under fill.
        const postRemovalStore = makeStore({ includeA2: false, includeA8: true, includeD1: true });
        await writeAuthStore(postRemovalStore);
        poolsStore.writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: [A8_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1],
          strategy: { kind: "inherit" },
          placement: "fill",
        });
        const transportErr = captureRealMissingAccountError(postRemovalStore);
        return makeAttemptResult(makeErrorAssistant(transportErr.message), {
          outboundTransportError: transportErr,
        });
      }
      return makeAttemptResult(makeOkAssistant());
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      agentDir: tmpDir,
      poolId: "g1",
      fallbacksOverride: [],
      runId: "run-g1-a2-removed",
      run: (provider, model) =>
        runEmbeddedPiAgent({
          sessionId: "sess-t1211-removed",
          sessionKey,
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "continue work",
          provider,
          model,
          authProfileId: A2_VIA,
          authProfileIdSource: "auto",
          poolId: "g1",
          timeoutMs: 10_000,
          runId: "run-g1-a2-removed",
        }),
    });

    // Moved off removed a2 onto a8 (first in g1 fill order), never Default Pool, and finished cleanly.
    expect(attemptedProfiles).toEqual([A2_VIA, A8_VIA]);
    expect(result.result.payloads?.[0]?.text).toBe("ok");

    // Session row is updated at once so later turns and compaction stay on a8.
    const row = getSessionEntry(sessionStorePath, sessionKey);
    expect(row?.authProfileOverride).toBe(A8_VIA);
    expect(row?.authProfileOverrideSource).toBe("auto");
    expect(row?.authProfileMove).toMatchObject({
      from: A2_VIA,
      to: A8_VIA,
      cause: "unavailable",
    });
  });

  it("unpinned g1 session fails plainly with no cooldown wait when a2 is removed and no healthy pool account remains", async () => {
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [OUTSIDE_DEFAULT_POOL],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, ONLY_PICKED_G1, OFF_G1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });

    await writeAuthStore(makeStore({ includeA2: true, includeA8: false, includeD1: false }));

    const attemptedProfiles: string[] = [];
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const stopEvents = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "error") {
        lifecycleErrors.push(evt.data);
      }
    });
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      const postRemovalStore = makeStore({ includeA2: false, includeA8: false, includeD1: false });
      await writeAuthStore(postRemovalStore);
      poolsStore.writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [ONLY_PICKED_G1, OFF_G1],
        strategy: { kind: "inherit" },
        placement: "fill",
      });
      const transportErr = captureRealMissingAccountError(postRemovalStore);
      return makeAttemptResult(makeErrorAssistant(transportErr.message), {
        outboundTransportError: transportErr,
      });
    });

    try {
      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: MODEL,
        agentDir: tmpDir,
        poolId: "g1",
        fallbacksOverride: [],
        runId: "run-g1-empty-after-remove",
        run: (provider, model) =>
          runEmbeddedPiAgent({
            sessionId: "sess-t1211-empty",
            sessionKey: "agent:local-dev:subagent:a2a-empty",
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "continue work",
            provider,
            model,
            authProfileId: A2_VIA,
            authProfileIdSource: "auto",
            poolId: "g1",
            timeoutMs: 10_000,
            runId: "run-g1-empty-after-remove",
          }),
      });

      // Never escaped g1 into Default Pool, only-when-picked, or off accounts; fails plainly with no cooldown wait.
      expect(attemptedProfiles).toEqual([A2_VIA]);
      expect(result.result.payloads?.[0]?.isError).toBe(true);
      expect(result.result.payloads?.[0]?.text).toContain("isn't available right now; it was not sent anywhere");
      expect(lifecycleErrors).toHaveLength(1);
      expect(lifecycleErrors[0]?.cooldownResetAt).toBeUndefined();
    } finally {
      stopEvents();
    }
  });

  it("pinned session in g1 follows #1211 pinned rule when a2 is removed mid-run: moves in-pool, keeps pin, emits notice", async () => {
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [OUTSIDE_DEFAULT_POOL],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, A8_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });

    const initialStore = makeStore({ includeA2: true, includeA8: true, includeD1: true });
    await writeAuthStore(initialStore);
    const allowed = resolvePinnedTurnAllowedProfiles({
      store: initialStore,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    expect(allowed).toEqual([A2_VIA, A8_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1]);

    const sessionKey = "agent:local-dev:subagent:a2a-pinned-g1";
    await upsertSessionStoreEntry({
      storePath: sessionStorePath,
      sessionKey,
      entry: {
        sessionId: "sess-t1211-removed",
        updatedAt: Date.now() - 60_000,
        authProfileOverride: A2_VIA,
        authProfileOverrideSource: "user",
        poolId: "g1",
      },
    });

    const attemptedProfiles: string[] = [];
    const failoverEvents: Array<Record<string, unknown>> = [];
    const stopEvents = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
        failoverEvents.push(evt.data);
      }
    });

    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      if (pid === A2_VIA) {
        const postRemovalStore = makeStore({ includeA2: false, includeA8: true, includeD1: true });
        await writeAuthStore(postRemovalStore);
        poolsStore.writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: [A8_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1],
          strategy: { kind: "inherit" },
          placement: "fill",
        });
        const transportErr = captureRealMissingAccountError(postRemovalStore);
        return makeAttemptResult(makeErrorAssistant(transportErr.message), {
          outboundTransportError: transportErr,
        });
      }
      return makeAttemptResult(makeOkAssistant());
    });

    try {
      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: MODEL,
        pickedModel: true,
        agentDir: tmpDir,
        poolId: "g1",
        namedProfileId: A2_VIA,
        primaryAllowedProfileIds: allowed,
        fallbacksOverride: [],
        runId: "run-g1-pinned-removed",
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-t1211-removed",
            sessionKey,
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "keep writing",
            provider,
            model,
            authProfileId: A2_VIA,
            authProfileIdSource: "user",
            poolId: "g1",
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId: "run-g1-pinned-removed",
          }),
      });

      expect(attemptedProfiles).toEqual([A2_VIA, A8_VIA]);
      expect(result.result.payloads?.[0]?.text).toBe("ok");
      expect(failoverEvents).toHaveLength(1);
      expect(failoverEvents[0]?.fromProfileId).toBe(A2_VIA);
      expect(failoverEvents[0]?.toProfileId).toBe(A8_VIA);
      expect(String(failoverEvents[0]?.text)).toContain("is unavailable right now; moved this turn to D3 G1");
      expect(String(failoverEvents[0]?.text)).toContain("in the same pool. Your pin stays on");

      // Stored user pin is never overwritten.
      const row = getSessionEntry(sessionStorePath, sessionKey);
      expect(row?.authProfileOverride).toBe(A2_VIA);
      expect(row?.authProfileOverrideSource).toBe("user");
      expect(row?.authProfileMove).toBeUndefined();
    } finally {
      stopEvents();
    }
  });

  it("mid-run thrown promptError OutboundTransportError also rotates within pool", async () => {
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });

    await writeAuthStore(makeStore({ includeA2: true, includeA8: false, includeD1: true }));

    const attemptedProfiles: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      if (pid === A2_VIA) {
        const postRemovalStore = makeStore({ includeA2: false, includeA8: true, includeD1: true });
        await writeAuthStore(postRemovalStore);
        poolsStore.writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: [A8_VIA, DIRECT_D1],
          strategy: { kind: "inherit" },
          placement: "fill",
        });
        const transportErr = captureRealMissingAccountError(postRemovalStore);
        return makeAttemptResult(makeErrorAssistant(transportErr.message), {
          promptError: transportErr,
        });
      }
      return makeAttemptResult(makeOkAssistant());
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      agentDir: tmpDir,
      poolId: "g1",
      fallbacksOverride: [],
      runId: "run-g1-prompt-error-removed",
      run: (provider, model) =>
        runEmbeddedPiAgent({
          sessionId: "sess-t1211-prompt-err",
          sessionKey: "agent:local-dev:subagent:a2a-prompt-err",
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "continue work",
          provider,
          model,
          authProfileId: A2_VIA,
          authProfileIdSource: "auto",
          poolId: "g1",
          timeoutMs: 10_000,
          runId: "run-g1-prompt-error-removed",
        }),
    });

    expect(attemptedProfiles).toEqual([A2_VIA, A8_VIA]);
    expect(result.result.payloads?.[0]?.text).toBe("ok");
  });

  it("createOutboundTransportStreamWrapper reports OutboundTransportError via onOutboundTransportError and sends nothing", () => {
    const postRemovalStore = makeStore({ includeA2: false, includeD1: true });
    let captured: OutboundTransportError | undefined;
    const baseStream = vi.fn();
    const wrapped = createOutboundTransportStreamWrapper(baseStream as never, {
      store: postRemovalStore,
      profileId: A2_VIA,
      kind: "chat",
      onOutboundTransportError: (err) => {
        captured = err;
      },
    });

    expect(() => wrapped(TEST_MODEL, { messages: [] } as never, { apiKey: ROUTER_KEY } as never)).toThrow(
      OutboundTransportError,
    );
    expect(baseStream).not.toHaveBeenCalled();
    expect(captured).toBeInstanceOf(OutboundTransportError);
    expect(captured?.reason).toBe("virtual_account_missing");
    expect(captured?.profileId).toBe(A2_VIA);
  });

  it("settleSessionAccount re-places a removed auto account on pool-less installs, and placedAccountMovedAtLimit accepts removed startedOn", () => {
    const storeWithoutA2: AuthProfileStore = {
      ...makeStore({ includeA2: false, includeD1: true }),
      order: { anthropic: [DIRECT_D1, OUTSIDE_DEFAULT_POOL] },
    };
    const deps: SessionPlacementDeps = {
      usageOf: () => undefined,
      profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
      recent: new RecentPlacements(),
      requestRead: () => {},
    };

    const autoRow: SessionEntry = {
      sessionId: "sess-poolless",
      updatedAt: 1,
      authProfileOverride: A2_VIA,
      authProfileOverrideSource: "auto",
    };
    const placed = settleSessionAccount({
      entry: autoRow,
      store: storeWithoutA2,
      provider: "anthropic",
      now: Date.now(),
      deps,
    });
    expect(placed).toBe(DIRECT_D1);
    expect(autoRow.authProfileOverride).toBe(DIRECT_D1);

    // User pin stays untouched.
    const userRow: SessionEntry = {
      sessionId: "sess-poolless-pin",
      updatedAt: 1,
      authProfileOverride: A2_VIA,
      authProfileOverrideSource: "user",
    };
    expect(
      settleSessionAccount({
        entry: userRow,
        store: storeWithoutA2,
        provider: "anthropic",
        now: Date.now(),
        deps,
      }),
    ).toBeUndefined();
    expect(userRow.authProfileOverride).toBe(A2_VIA);

    // placedAccountMovedAtLimit recognizes an account removed mid-run.
    const movedFrom = placedAccountMovedAtLimit({
      store: storeWithoutA2,
      startedOn: A2_VIA,
      startedOnSource: "auto",
      servedOn: DIRECT_D1,
      unavailableThisRun: new Set([A2_VIA]),
      provider: "anthropic",
    });
    expect(movedFrom).toBe(A2_VIA);
  });

  it("transient connection_unhealthy mid-run keeps the auto session on the account that answered", async () => {
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [OUTSIDE_DEFAULT_POOL],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, A8_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });

    const store = makeStore({ includeA2: true, includeA8: true, includeD1: true });
    await writeAuthStore(store);

    const sessionKey = "agent:local-dev:subagent:a2a-router-blip";
    await upsertSessionStoreEntry({
      storePath: sessionStorePath,
      sessionKey,
      entry: {
        sessionId: "sess-t1211-removed",
        updatedAt: Date.now() - 60_000,
        authProfileOverride: A2_VIA,
        authProfileOverrideSource: "auto",
        poolId: "g1",
      },
    });

    const adapter = createCliProxyVirtualAccountAdapter();
    const attemptedProfiles: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      if (pid === A2_VIA) {
        // Arm the router's real 20 s connection hold (e.g. a 5 s CLIProxyAPI restart), then hit prepareOutboundStreamCall.
        adapter.classifyError(
          {
            connectionProfileId: "cliproxy:default",
            providerId: "cliproxy",
            baseUrl: "http://127.0.0.1:8317",
          },
          {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "claude-a2.json",
            label: "CLIProxyAPI",
          },
          { message: "connect ECONNREFUSED 127.0.0.1:8317", networkError: true },
        );
        let transportErr: OutboundTransportError | undefined;
        try {
          prepareOutboundStreamCall(TEST_MODEL, { apiKey: ROUTER_KEY } as never, {
            store,
            profileId: A2_VIA,
          });
        } catch (err) {
          if (err instanceof OutboundTransportError) {
            transportErr = err;
          }
        }
        expect(transportErr).toBeInstanceOf(OutboundTransportError);
        expect(transportErr?.reason).toBe("connection_unhealthy");
        return makeAttemptResult(makeErrorAssistant(transportErr!.message), {
          outboundTransportError: transportErr,
        });
      }
      return makeAttemptResult(makeOkAssistant());
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      agentDir: tmpDir,
      poolId: "g1",
      fallbacksOverride: [],
      runId: "run-g1-router-blip",
      run: (provider, model) =>
        runEmbeddedPiAgent({
          sessionId: "sess-t1211-removed",
          sessionKey,
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "continue work during router restart",
          provider,
          model,
          authProfileId: A2_VIA,
          authProfileIdSource: "auto",
          poolId: "g1",
          timeoutMs: 10_000,
          runId: "run-g1-router-blip",
        }),
    });

    // Rotated off router accounts onto direct D1 in g1 (skipping sibling router copy a8).
    expect(attemptedProfiles).toEqual([A2_VIA, DIRECT_D1]);
    expect(result.result.payloads?.[0]?.text).toBe("ok");

    // The history is in D1's cache now, so the session stays there once the 20 s hold clears.
    const row = getSessionEntry(sessionStorePath, sessionKey);
    expect(row?.authProfileOverride).toBe(DIRECT_D1);
    expect(row?.authProfileOverrideSource).toBe("auto");
    expect(row?.authProfileMove).toMatchObject({ from: A2_VIA, to: DIRECT_D1, cause: "unavailable" });
  });
});
