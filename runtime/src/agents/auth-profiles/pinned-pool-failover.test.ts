import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { prepareProviderRuntimeAuth } from "../../plugins/provider-runtime.js";
import { FailoverError } from "../failover-error.js";
import { isModelFallbackFailureError, resolveCooldownWaitResetAt } from "../model-fallback-failure.js";
import { runWithModelFallback } from "../model-fallback.js";
import type { EmbeddedRunAttemptResult } from "../pi-embedded-runner/run/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import * as poolsStore from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolvePinnedTurnAllowedProfiles } from "./payer-affinity.js";
import { formatPinYieldNotice } from "./pin-yield-notice.js";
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
const A3_VIA = "anthropic:via:cliproxy:a3";
const DIRECT_D1 = "anthropic:default";
const OUTSIDE_DEFAULT_POOL = "anthropic:outside";
const ONLY_PICKED_G1 = "anthropic:g1-only-picked";
const OFF_G1 = "anthropic:g1-off";
const MODEL = "claude-opus-5-5";
const RESET_DURATION_MS = (1 * 60 + 28) * 60_000; // 1h28m
const CLIPROXY_429_BODY = `429 {"error":{"code":"model_cooldown","message":"All credentials for model a2/${MODEL} are cooling down. Your quota will reset after 1h28m."}}`;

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

function makeAttemptResult(lastAssistant: AssistantMessage): EmbeddedRunAttemptResult {
  return {
    aborted: false,
    timedOut: false,
    timedOutDuringCompaction: false,
    promptError: null,
    sessionIdUsed: "sess-t1210",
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
  };
}

function makeLocalStore(overrides?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: "router-client-key", // secret-scan-ok: inert fixture
      },
      [A2_VIA]: {
        type: "api_key",
        provider: "anthropic",
        key: "router-client-key", // secret-scan-ok: inert fixture
        accountKind: "subscription",
        metadata: { displayName: "D2 G1" },
        servedModels: [MODEL],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "claude-a2.json",
          label: "CLIProxyAPI",
        },
      },
      [DIRECT_D1]: {
        type: "api_key",
        provider: "anthropic",
        key: "direct-d1-key", // secret-scan-ok: inert fixture
        metadata: { displayName: "D1 G1" },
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
    },
    accountPlace: {
      [A2_VIA]: "routable",
      [DIRECT_D1]: "routable",
      [OUTSIDE_DEFAULT_POOL]: "routable",
      [ONLY_PICKED_G1]: "not_routable",
      [OFF_G1]: "routable",
    },
    arcUse: {
      [A2_VIA]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      [DIRECT_D1]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      [OUTSIDE_DEFAULT_POOL]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      [ONLY_PICKED_G1]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      [OFF_G1]: { allowed: false, by: "operator", at: "2026-12-10T10:00:00Z" },
    },
    ...overrides,
  };
}

/** A Claude account served through the CLIProxyAPI router, as adapter sync stores it. */
function routerCopy(
  prefix: string,
  displayName: string,
  status?: "disabled_upstream",
): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    metadata: { displayName },
    servedModels: [MODEL],
    servedKinds: ["chat"],
    ...(status ? { display: { status } } : {}),
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `claude-${prefix}.json`,
      label: "CLIProxyAPI",
    },
  };
}

describe("T-1210 pinned session in-pool failover and cooldown wait", () => {
  let tmpDir: string;
  let routingDbPath: string;
  let sessionFile: string;
  let workspaceDir: string;
  const cfg: PlayerOneConfig = {};

  beforeEach(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "t1210-pinned-pool-"));
    routingDbPath = path.join(tmpDir, "routing.db");
    sessionFile = path.join(tmpDir, "session.jsonl");
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(routingDbPath);
    clearRuntimeAuthProfileStoreSnapshots();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    runEmbeddedAttemptMock.mockReset();
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function writeAuthStore(store: AuthProfileStore): Promise<void> {
    await fs.writeFile(path.join(tmpDir, "auth-profiles.json"), JSON.stringify(store, null, 2));
    clearRuntimeAuthProfileStoreSnapshots();
  }

  it("Local case: g1 with a2 pinned moves to anthropic:default on 1h28m 429 with visible line, and returns to a2 after reset", async () => {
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
      accountOrder: [A2_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
    });

    const store = makeLocalStore();
    await writeAuthStore(store);

    // 1. Allowed-profile resolver gives pool g1's own accounts, the pin first, instead of narrowing to cliproxy only.
    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    expect(allowed).toEqual([A2_VIA, DIRECT_D1]);

    // 2. Run a pinned turn: a2 gets CLIProxyAPI 429 ("reset after 1h28m"), rotates to anthropic:default in g1.
    const attemptedProfiles: string[] = [];
    const failoverEvents: Array<Record<string, unknown>> = [];
    const stopEvents = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
        failoverEvents.push(evt.data);
      }
    });

    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const p = rawParams as { authProfileId?: string };
      const pid = p.authProfileId ?? "unknown";
      attemptedProfiles.push(pid);
      if (pid === A2_VIA) {
        return makeAttemptResult(makeErrorAssistant(CLIPROXY_429_BODY));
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
        ...(allowed ? { primaryAllowedProfileIds: allowed } : {}),
        fallbacksOverride: [],
        runId: "run-local-g1-move",
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-local-worker",
            sessionKey: "agent:local-dev:subagent:a2a-acme-tokens",
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "finish Acme.Tokens",
            provider,
            model,
            authProfileId: A2_VIA,
            authProfileIdSource: "user",
            poolId: "g1",
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId: "run-local-g1-move",
          }),
      });
      expect(result.provider).toBe("anthropic");
      expect(attemptedProfiles).toEqual([A2_VIA, DIRECT_D1]);
      expect(failoverEvents).toHaveLength(1);
      expect(failoverEvents[0]).toMatchObject({
        phase: "account_failover",
        fromProfileId: A2_VIA,
        toProfileId: DIRECT_D1,
        poolId: "g1",
      });
      const rawText = failoverEvents[0]?.text;
      const text = typeof rawText === "string" ? rawText : "";
      expect(text).toContain("D2 G1 · via CLIProxyAPI");
      expect(text).toContain("D1 G1");
      expect(text).toContain("in the same pool");
      expect(text).toContain("Your pin stays on D2 G1 · via CLIProxyAPI.");
      expect(text).toContain("The account serving now bills per use.");
      expect(typeof failoverEvents[0]?.resetUntil).toBe("number");
    } finally {
      stopEvents();
    }

    // 3. Once a2's cooldown clears, the stored pin stays on a2 so a2 serves again.
    const clearedStore = makeLocalStore();
    await writeAuthStore(clearedStore);
    attemptedProfiles.length = 0;
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const p = rawParams as { authProfileId?: string };
      attemptedProfiles.push(p.authProfileId ?? "unknown");
      return makeAttemptResult(makeOkAssistant());
    });
    await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      pickedModel: true,
      agentDir: tmpDir,
      poolId: "g1",
      namedProfileId: A2_VIA,
      fallbacksOverride: [],
      runId: "run-local-g1-back-to-pin",
      run: (provider, model) =>
        runEmbeddedPiAgent({
          sessionId: "sess-local-worker",
          sessionKey: "agent:local-dev:subagent:a2a-acme-tokens",
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "next turn after reset",
          provider,
          model,
          authProfileId: A2_VIA,
          authProfileIdSource: "user",
          poolId: "g1",
          timeoutMs: 10_000,
          runId: "run-local-g1-back-to-pin",
        }),
    });
    expect(attemptedProfiles).toEqual([A2_VIA]);
  });

  it.each([
    ["a sandboxed session", "agent:local-dev:subagent:a2a-sandboxed"],
    ["a sandboxed run with no session key", undefined],
  ])(
    "%s: the failover notice names no account by its name, and carries the operator's sentence apart",
    async (_, sessionKey) => {
      // The account it moves to has an old-style id that holds an email, and no name of its own.
      const EMAIL_ID = "anthropic:jane.doe@example.com";
      poolsStore.writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [A2_VIA, EMAIL_ID],
        strategy: { kind: "inherit" },
      });
      const base = makeLocalStore();
      const store = makeLocalStore({
        profiles: {
          ...base.profiles,
          [EMAIL_ID]: { type: "api_key", provider: "anthropic", key: "email-account-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { ...base.accountPlace, [EMAIL_ID]: "routable" },
        arcUse: { ...base.arcUse, [EMAIL_ID]: { allowed: true, by: "operator", at: "2026-12-10T18:54:00Z" } },
      });
      await writeAuthStore(store);
      const sandboxedCfg = {
        ...cfg,
        agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, sandbox: { mode: "all" } } },
      } as typeof cfg;
      const failoverEvents: Array<Record<string, unknown>> = [];
      const stopEvents = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
          failoverEvents.push(evt.data);
        }
      });
      runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
        const pid = (rawParams as { authProfileId?: string }).authProfileId;
        return makeAttemptResult(pid === A2_VIA ? makeErrorAssistant(CLIPROXY_429_BODY) : makeOkAssistant());
      });
      try {
        await runWithModelFallback({
          cfg: sandboxedCfg,
          provider: "anthropic",
          model: MODEL,
          pickedModel: true,
          agentDir: tmpDir,
          poolId: "g1",
          namedProfileId: A2_VIA,
          primaryAllowedProfileIds: [A2_VIA, EMAIL_ID],
          fallbacksOverride: [],
          runId: "run-sandboxed-g1-move",
          run: (provider, model, runOptions) =>
            runEmbeddedPiAgent({
              sessionId: "sess-sandboxed-worker",
              ...(sessionKey ? { sessionKey } : {}),
              sessionFile,
              workspaceDir,
              agentDir: tmpDir,
              config: sandboxedCfg,
              prompt: "finish Acme.Tokens",
              provider,
              model,
              authProfileId: A2_VIA,
              authProfileIdSource: "user",
              poolId: "g1",
              ...(runOptions?.allowedProfileIds !== undefined
                ? { allowedProfileIds: runOptions.allowedProfileIds }
                : {}),
              timeoutMs: 10_000,
              runId: "run-sandboxed-g1-move",
            }),
        });
        expect(failoverEvents).toHaveLength(1);
        const event = failoverEvents[0] ?? {};
        const agentSide = JSON.stringify({
          text: event.text,
          fromLabel: event.fromLabel,
          toLabel: event.toLabel,
          fromProfileId: event.fromProfileId,
          toProfileId: event.toProfileId,
        });
        expect(agentSide).not.toContain("D2 G1");
        expect(agentSide).not.toContain("jane");
        expect(String(event.text)).toMatch(/^Your pinned .*account \(/u);
        expect(String(event.operatorText)).toContain("D2 G1 · via CLIProxyAPI");
        expect(String(event.operatorText)).toContain("jane");
      } finally {
        stopEvents();
      }
    },
  );

  it("every account in g1 cooling: never leaves pool g1 (ignores healthy Default Pool, only-when-picked, and off accounts) and emits cooldownResetAt", async () => {
    const now = Date.now();
    const resetAt = now + RESET_DURATION_MS;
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
    });

    const store = makeLocalStore({
      usageStats: {
        [A2_VIA]: {
          errorCount: 1,
          modelCooldowns: { [MODEL]: { until: resetAt, reason: "model_cooldown" } },
        },
        [DIRECT_D1]: {
          errorCount: 1,
          usageCooldownUntil: resetAt + 10 * 60_000,
          usageCooldownReason: "5h-limit",
        },
      },
    });
    await writeAuthStore(store);

    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
      now,
    });
    expect(allowed).toEqual([A2_VIA, DIRECT_D1, ONLY_PICKED_G1, OFF_G1]);

    const attemptedProfiles: string[] = [];
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const stopEvents = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "error") {
        lifecycleErrors.push(evt.data);
      }
    });
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const p = rawParams as { authProfileId?: string };
      attemptedProfiles.push(p.authProfileId ?? "unknown");
      return makeAttemptResult(makeOkAssistant());
    });

    try {
      let caught: unknown;
      try {
        await runWithModelFallback({
          cfg,
          provider: "anthropic",
          model: MODEL,
          pickedModel: true,
          agentDir: tmpDir,
          poolId: "g1",
          namedProfileId: A2_VIA,
          primaryAllowedProfileIds: allowed,
          fallbacksOverride: [],
          runId: "run-g1-all-cooling",
          run: (provider, model, runOptions) =>
            runEmbeddedPiAgent({
              sessionId: "sess-g1-wait",
              sessionKey: "agent:local-ops:subagent:a2a-worker1",
              sessionFile,
              workspaceDir,
              agentDir: tmpDir,
              config: cfg,
              prompt: "continue build",
              provider,
              model,
              authProfileId: A2_VIA,
              authProfileIdSource: "user",
              poolId: "g1",
              allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
              ...(runOptions?.allowedProfileIds !== undefined
                ? { allowedProfileIds: runOptions.allowedProfileIds }
                : {}),
              timeoutMs: 10_000,
              runId: "run-g1-all-cooling",
            }),
        });
      } catch (err) {
        caught = err;
      }

      // Neither Default Pool's healthy account nor g1's only-when-picked / off accounts may be tried.
      expect(attemptedProfiles).toEqual([]);
      expect(isModelFallbackFailureError(caught)).toBe(true);
      if (isModelFallbackFailureError(caught)) {
        const computedReset = resolveCooldownWaitResetAt(caught, now);
        expect(computedReset).toBeDefined();
        expect(Math.abs((computedReset ?? 0) - resetAt)).toBeLessThan(5_000);
      }
      expect(lifecycleErrors).toHaveLength(1);
      expect(typeof lifecycleErrors[0]?.cooldownResetAt).toBe("number");
      expect(Math.abs((lifecycleErrors[0]?.cooldownResetAt as number) - resetAt)).toBeLessThan(5_000);
    } finally {
      stopEvents();
    }
  });

  it("pinned direct account in a pool with no other routable account waits with cooldownResetAt", async () => {
    const now = Date.now();
    const resetAt = now + 45 * 60_000;
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [OUTSIDE_DEFAULT_POOL],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "solo-direct",
      name: "Solo Direct",
      isDefault: false,
      accountOrder: [DIRECT_D1, ONLY_PICKED_G1, OFF_G1],
      strategy: { kind: "inherit" },
    });

    const store = makeLocalStore({
      usageStats: {
        [DIRECT_D1]: {
          errorCount: 1,
          usageCooldownUntil: resetAt,
          usageCooldownReason: "5h-limit",
        },
      },
    });
    await writeAuthStore(store);

    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: DIRECT_D1,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "solo-direct",
      now,
    });
    expect(allowed).toEqual([DIRECT_D1, ONLY_PICKED_G1, OFF_G1]);

    const attemptedProfiles: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const p = rawParams as { authProfileId?: string };
      attemptedProfiles.push(p.authProfileId ?? "unknown");
      return makeAttemptResult(makeOkAssistant());
    });

    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: MODEL,
        pickedModel: true,
        agentDir: tmpDir,
        poolId: "solo-direct",
        namedProfileId: DIRECT_D1,
        primaryAllowedProfileIds: allowed,
        fallbacksOverride: [],
        runId: "run-direct-solo-wait",
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-direct-solo",
            sessionKey: "agent:local-ops:subagent:a2a-direct-solo",
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "work",
            provider,
            model,
            authProfileId: DIRECT_D1,
            authProfileIdSource: "user",
            poolId: "solo-direct",
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId: "run-direct-solo-wait",
          }),
      });
    } catch (err) {
      caught = err;
    }

    expect(attemptedProfiles).toEqual([]);
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      const computedReset = resolveCooldownWaitResetAt(caught, now);
      expect(computedReset).toBeDefined();
      expect(Math.abs((computedReset ?? 0) - resetAt)).toBeLessThan(5_000);
    }
  });

  it("tells the chat of each account that takes over in one turn, and that the last one bills", async () => {
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, A3_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });
    const base = makeLocalStore();
    const store = makeLocalStore({
      profiles: { ...base.profiles, [A3_VIA]: routerCopy("a3", "D3 G1") },
      accountPlace: { ...base.accountPlace, [A3_VIA]: "routable" },
    });
    await writeAuthStore(store);
    const attempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const profileId = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attempted.push(profileId);
      return makeAttemptResult(profileId === DIRECT_D1 ? makeOkAssistant() : makeErrorAssistant(CLIPROXY_429_BODY));
    });
    const told: Array<Record<string, unknown>> = [];
    const stopEvents = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
        told.push(evt.data);
      }
    });
    try {
      await runEmbeddedPiAgent({
        sessionId: "sess-two-moves",
        sessionKey: "agent:local-dev:subagent:two-moves",
        sessionFile,
        workspaceDir,
        agentDir: tmpDir,
        config: cfg,
        prompt: "go on",
        provider: "anthropic",
        model: MODEL,
        authProfileId: A2_VIA,
        authProfileIdSource: "user",
        poolId: "g1",
        allowedProfileIds: [A2_VIA, A3_VIA, DIRECT_D1],
        timeoutMs: 10_000,
        runId: "run-two-moves",
      });
    } finally {
      stopEvents();
    }
    expect(attempted).toEqual([A2_VIA, A3_VIA, DIRECT_D1]);
    expect(told.map(({ fromProfileId, toProfileId }) => [fromProfileId, toProfileId])).toEqual([
      [A2_VIA, A3_VIA],
      [A2_VIA, DIRECT_D1],
    ]);
    expect(told[0]?.text).not.toContain("bills per use");
    expect(told[1]?.text).toContain("moved this turn to D1 G1");
    expect(told[1]?.text).toContain("The account serving now bills per use.");
  });

  it.each(["refused the model", "gives no key", "is paused in its router"] as const)(
    "tells the chat, naming no limit, when the named account %s and one that bills serves",
    async (why) => {
      poolsStore.writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [A2_VIA, DIRECT_D1],
        strategy: { kind: "inherit" },
      });
      const base = makeLocalStore();
      const paused = { ...base.profiles, [A2_VIA]: routerCopy("a2", "D2 G1", "disabled_upstream") };
      await writeAuthStore(why === "is paused in its router" ? makeLocalStore({ profiles: paused }) : base);
      if (why === "refused the model") {
        noteModelRefusedByAccount({ provider: "anthropic", modelId: MODEL, profileId: A2_VIA });
      }
      if (why === "gives no key") {
        vi.mocked(prepareProviderRuntimeAuth).mockImplementation(async ({ context }) => {
          if (context.profileId === A2_VIA) {
            throw new FailoverError("The sign-in was refused.", {
              reason: "auth",
              provider: "anthropic",
              profileId: A2_VIA,
            });
          }
          return undefined;
        });
      }
      const told: Array<Record<string, unknown>> = [];
      const stopEvents = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
          told.push(evt.data);
        }
      });
      try {
        const attempted = await runPinnedTurn({
          allowed: [A2_VIA, DIRECT_D1],
          runId: `run-first-pick-${why.replaceAll(" ", "-")}`,
          failOn: [],
        });
        expect(attempted).toEqual([DIRECT_D1]);
      } finally {
        stopEvents();
        clearModelAccountRefusals();
        vi.mocked(prepareProviderRuntimeAuth).mockImplementation(async () => undefined);
      }
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ fromProfileId: A2_VIA, toProfileId: DIRECT_D1 });
      expect(told[0]?.text).toContain("is unavailable right now; moved this turn to D1 G1");
      expect(told[0]?.text).toContain("The account serving now bills per use.");
      expect(told[0]?.text).not.toMatch(/limit|cooling/);
      expect(told[0]?.resetUntil).toBeUndefined();
    },
  );

  it("pool-less install: keeps payer-affinity unchanged (same-connection :via: siblings only, never direct)", () => {
    // No pools written -> isPoolListFenced(undefined) is false.
    expect(poolsStore.isPoolListFenced(undefined)).toBe(false);
    const store = makeLocalStore({
      profiles: {
        ...makeLocalStore().profiles,
        [A3_VIA]: {
          type: "api_key",
          provider: "anthropic",
          key: "router-client-key", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: [MODEL],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a3",
            ref: "claude-a3.json",
            label: "CLIProxyAPI",
          },
        },
      },
      arcUse: {
        ...makeLocalStore().arcUse,
        [A3_VIA]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      },
    });
    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
    });
    expect(allowed).toEqual([A2_VIA, A3_VIA]);
    expect(allowed).not.toContain(DIRECT_D1);
  });

  it("noAccountRotation vendor stays confined to the pinned account even inside a fenced pool", () => {
    const agy1 = "google-antigravity:u1";
    const agy2 = "google-antigravity:u2";
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [agy1, agy2],
      strategy: { kind: "inherit" },
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [agy1]: { type: "oauth", provider: "google-antigravity", expires: Date.now() + 3_600_000 },
        [agy2]: { type: "oauth", provider: "google-antigravity", expires: Date.now() + 3_600_000 },
      },
    };
    expect(
      resolvePinnedTurnAllowedProfiles({
        store,
        profileId: agy1,
        provider: "google-antigravity",
        poolId: "g1",
      }),
    ).toEqual([agy1]);
  });

  it("formatPinYieldNotice says a busy pinned account is busy, and names no limit or reset", () => {
    const now = Date.parse("2026-12-10T16:52:00Z");
    const store = makeLocalStore({
      usageStats: {
        [A2_VIA]: {
          errorCount: 1,
          modelCooldowns: { [MODEL]: { until: now + 60_000, reason: "model_cooldown" } },
        },
      },
    });
    const notice = formatPinYieldNotice({
      store,
      pinnedProfileId: A2_VIA,
      servedProfileId: DIRECT_D1,
      modelId: MODEL,
      inPool: true,
      busy: true,
      now,
    });
    expect(notice.text).toBe(
      "D2 G1 · via CLIProxyAPI is busy with other requests; moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
    );
    expect(notice.resetUntil).toBeUndefined();
  });

  it("formatPinYieldNotice writes plain-fact line with pinned account, sibling, reset time, and pin retention", () => {
    const now = Date.parse("2026-12-10T16:52:00Z");
    const resetAt = Date.parse("2026-12-10T18:20:00Z");
    const store = makeLocalStore({
      usageStats: {
        [A2_VIA]: {
          errorCount: 1,
          modelCooldowns: { [MODEL]: { until: resetAt, reason: "model_cooldown" } },
        },
      },
    });
    const notice = formatPinYieldNotice({
      store,
      pinnedProfileId: A2_VIA,
      servedProfileId: DIRECT_D1,
      modelId: MODEL,
      inPool: true,
      now,
    });
    expect(notice.text).toBe(
      "D2 G1 · via CLIProxyAPI hit its limit (resets 18:20 UTC); moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
    );
  });

  it("formatPinYieldNotice says a resting pin's provider is overloaded, after a real reset or a missing account", () => {
    const now = Date.parse("2026-12-10T16:52:00Z");
    const resetAt = Date.parse("2026-12-10T18:20:00Z");
    const textOf = (store: AuthProfileStore, more: { overloaded?: boolean; unavailable?: boolean }) =>
      formatPinYieldNotice({ store, pinnedProfileId: A2_VIA, servedProfileId: DIRECT_D1, modelId: MODEL, now, ...more })
        .text;
    const moved = "; moved this turn to D1 G1. Your pin stays on D2 G1 · via CLIProxyAPI.";

    const resting = textOf(makeLocalStore(), { overloaded: true });
    expect(resting).toBe(`D2 G1 · via CLIProxyAPI's provider is overloaded${moved}`);
    expect(resting).not.toMatch(/cooling|limit/i);

    const atItsLimit = makeLocalStore({
      usageStats: {
        [A2_VIA]: { errorCount: 1, modelCooldowns: { [MODEL]: { until: resetAt, reason: "model_cooldown" } } },
      },
    });
    expect(textOf(atItsLimit, { overloaded: true })).toBe(
      `D2 G1 · via CLIProxyAPI hit its limit (resets 18:20 UTC)${moved}`,
    );
    expect(textOf(makeLocalStore(), { overloaded: true, unavailable: true })).toBe(
      `D2 G1 · via CLIProxyAPI is unavailable right now${moved}`,
    );
    expect(textOf(makeLocalStore(), {})).toBe(`D2 G1 · via CLIProxyAPI is cooling down${moved}`);
  });

  it("for a sandboxed session, names the accounts by their stand-ins and keeps the operator's sentence apart", () => {
    const now = Date.parse("2026-12-10T16:52:00Z");
    const resetAt = Date.parse("2026-12-10T18:20:00Z");
    const store = makeLocalStore({
      usageStats: {
        [A2_VIA]: { errorCount: 1, modelCooldowns: { [MODEL]: { until: resetAt, reason: "model_cooldown" } } },
      },
    });
    const notice = formatPinYieldNotice({
      store,
      pinnedProfileId: A2_VIA,
      servedProfileId: DIRECT_D1,
      modelId: MODEL,
      inPool: true,
      now,
      standIns: { from: "anthropic:acct-1a2b3c4d5e", to: "anthropic:acct-5e4d3c2b1a", providerLabel: "Claude" },
    });
    expect(notice.text).toBe(
      "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) hit its limit (resets 18:20 UTC); moved this turn to another Claude account (anthropic:acct-5e4d3c2b1a) in the same pool. Your pin stays on anthropic:acct-1a2b3c4d5e.",
    );
    expect(notice.text).not.toContain("D2 G1");
    expect(notice).toMatchObject({ fromLabel: "anthropic:acct-1a2b3c4d5e", toLabel: "anthropic:acct-5e4d3c2b1a" });
    expect(notice.operatorText).toBe(
      "D2 G1 · via CLIProxyAPI hit its limit (resets 18:20 UTC); moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
    );
  });

  it("for a sandboxed session, a busy pinned account is named by its stand-in too, with no limit or reset", () => {
    const now = Date.parse("2026-12-10T16:52:00Z");
    const resetAt = Date.parse("2026-12-10T18:20:00Z");
    const notice = formatPinYieldNotice({
      store: makeLocalStore({
        usageStats: {
          [A2_VIA]: { errorCount: 1, modelCooldowns: { [MODEL]: { until: resetAt, reason: "model_cooldown" } } },
        },
      }),
      pinnedProfileId: A2_VIA,
      servedProfileId: DIRECT_D1,
      busy: true,
      modelId: MODEL,
      inPool: true,
      now,
      standIns: { from: "anthropic:acct-1a2b3c4d5e", to: "anthropic:acct-5e4d3c2b1a", providerLabel: "Claude" },
    });
    expect(notice).toEqual({
      text: "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) is busy with other requests; moved this turn to another Claude account (anthropic:acct-5e4d3c2b1a) in the same pool. Your pin stays on anthropic:acct-1a2b3c4d5e.",
      operatorText:
        "D2 G1 · via CLIProxyAPI is busy with other requests; moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
      fromLabel: "anthropic:acct-1a2b3c4d5e",
      toLabel: "anthropic:acct-5e4d3c2b1a",
    });
  });

  it("for a sandboxed session, says its pinned account's provider is overloaded without the account's name", () => {
    const notice = formatPinYieldNotice({
      store: makeLocalStore(),
      pinnedProfileId: A2_VIA,
      servedProfileId: DIRECT_D1,
      overloaded: true,
      modelId: MODEL,
      standIns: { from: "anthropic:acct-1a2b3c4d5e", to: "anthropic:acct-5e4d3c2b1a", providerLabel: "Claude" },
    });
    expect(notice).toEqual({
      text: "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) can't answer because its provider is overloaded; moved this turn to another Claude account (anthropic:acct-5e4d3c2b1a). Your pin stays on anthropic:acct-1a2b3c4d5e.",
      operatorText:
        "D2 G1 · via CLIProxyAPI's provider is overloaded; moved this turn to D1 G1. Your pin stays on D2 G1 · via CLIProxyAPI.",
      fromLabel: "anthropic:acct-1a2b3c4d5e",
      toLabel: "anthropic:acct-5e4d3c2b1a",
    });
  });

  // Local, 10 Dec 2026: g1 = [a2 (D2), D1, a8 (D3, a second router copy, added 18:54)]; a writer pinned to a2 was on a8
  // at 19:12 and kept working.
  it("Local case, a :via: sibling: g1 = [a2, a8 via the same router, D1]; a2's 429 moves the pin to a8 in the same pool", async () => {
    const A8_VIA = "anthropic:via:cliproxy:a8";
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, A8_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
    });
    const base = makeLocalStore();
    const store = makeLocalStore({
      profiles: { ...base.profiles, [A8_VIA]: routerCopy("a8", "D3 G1") },
      accountPlace: { ...base.accountPlace, [A8_VIA]: "routable" },
      arcUse: { ...base.arcUse, [A8_VIA]: { allowed: true, by: "operator", at: "2026-12-10T18:54:00Z" } },
    });
    await writeAuthStore(store);
    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    expect(allowed).toEqual([A2_VIA, A8_VIA, DIRECT_D1]);
    const attempted = await runPinnedTurn({ allowed, runId: "run-local-g1-a8", failOn: [A2_VIA] });
    expect(attempted).toEqual([A2_VIA, A8_VIA]);
  });

  it("a router copy the router switched off (disabled_upstream) in the pool is never reached on pinned or unpinned turns, and waits when none is left", async () => {
    const A4_VIA = "anthropic:via:cliproxy:a4";
    const A5_VIA = "anthropic:via:cliproxy:a5";
    const now = Date.now();
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, DIRECT_D1, A4_VIA, A5_VIA],
      strategy: { kind: "inherit" },
    });
    const base = makeLocalStore();
    const a5OtherModel = {
      ...routerCopy("a5", "D5 G1"),
      servedModels: ["claude-sonnet-4-5"],
    };
    const store = makeLocalStore({
      profiles: {
        ...base.profiles,
        [A4_VIA]: routerCopy("a4", "D4 G1", "disabled_upstream"),
        [A5_VIA]: a5OtherModel,
      },
      accountPlace: { ...base.accountPlace, [A4_VIA]: "routable", [A5_VIA]: "routable" },
      arcUse: {
        ...base.arcUse,
        [A4_VIA]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
        [A5_VIA]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" },
      },
      operatorDisabled: {
        [DIRECT_D1]: { setAt: now - 60_000 },
      },
    });

    // 1. Unpinned (auto) turn: a2 hits 429, skips operator-off DIRECT_D1, router-paused a4, and non-serving a5.
    //    Then a follow-up turn while a2 is cooling makes zero attempts and waits with cooldownResetAt.
    await writeAuthStore(store);
    const autoAttempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      autoAttempted.push(pid);
      return makeAttemptResult(makeErrorAssistant(CLIPROXY_429_BODY));
    });
    const runAutoTurn = async (runId: string) =>
      await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: MODEL,
        pickedModel: true,
        agentDir: tmpDir,
        poolId: "g1",
        fallbacksOverride: [],
        runId,
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-g1-auto-wait",
            sessionKey: "agent:local-dev:subagent:a2a-g1-auto-wait",
            sessionFile,
            workspaceDir,
            agentDir: tmpDir,
            config: cfg,
            prompt: "keep writing",
            provider,
            model,
            authProfileId: A2_VIA,
            authProfileIdSource: "auto",
            poolId: "g1",
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId,
          }),
      });
    try {
      await runAutoTurn("run-g1-auto-skip-disabled-upstream-1");
    } catch {
      // Expected if the runner surfaces a terminal error; either way only a2 may have been attempted.
    }
    expect(autoAttempted).toEqual([A2_VIA]);

    // While a2 is now cooling, the next auto turn makes zero attempts (skips a4) and waits until a2's reset.
    autoAttempted.length = 0;
    let autoCaught: unknown;
    try {
      await runAutoTurn("run-g1-auto-skip-disabled-upstream-wait");
    } catch (err) {
      autoCaught = err;
    }
    expect(autoAttempted).toEqual([]);
    expect(isModelFallbackFailureError(autoCaught)).toBe(true);
    if (isModelFallbackFailureError(autoCaught)) {
      const computedReset = resolveCooldownWaitResetAt(autoCaught, now);
      expect(computedReset).toBeDefined();
      expect(Math.abs((computedReset ?? 0) - (now + RESET_DURATION_MS))).toBeLessThan(15_000);
    }

    // 2. Pinned (user) turn on the exact same pool: attempts only [a2], and waits on cooldown with zero attempts.
    await writeAuthStore(store);
    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    const pinnedAttempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      pinnedAttempted.push(pid);
      return makeAttemptResult(makeErrorAssistant(CLIPROXY_429_BODY));
    });
    const runUserTurn = async (runId: string) =>
      await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: MODEL,
        pickedModel: true,
        agentDir: tmpDir,
        poolId: "g1",
        namedProfileId: A2_VIA,
        ...(allowed ? { primaryAllowedProfileIds: allowed } : {}),
        fallbacksOverride: [],
        runId,
        run: (provider, model, runOptions) =>
          runEmbeddedPiAgent({
            sessionId: "sess-g1-user-wait",
            sessionKey: "agent:local-dev:subagent:a2a-g1-user-wait",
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
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
            timeoutMs: 10_000,
            runId,
          }),
      });
    try {
      await runUserTurn("run-g1-user-skip-disabled-upstream-1");
    } catch {
      // Expected if the runner surfaces a terminal error.
    }
    expect(pinnedAttempted).toEqual([A2_VIA]);

    pinnedAttempted.length = 0;
    let pinnedCaught: unknown;
    try {
      await runUserTurn("run-g1-user-skip-disabled-upstream-wait");
    } catch (err) {
      pinnedCaught = err;
    }
    expect(pinnedAttempted).toEqual([]);
    expect(isModelFallbackFailureError(pinnedCaught)).toBe(true);
    if (isModelFallbackFailureError(pinnedCaught)) {
      const computedReset = resolveCooldownWaitResetAt(pinnedCaught, now);
      expect(computedReset).toBeDefined();
      expect(Math.abs((computedReset ?? 0) - (now + RESET_DURATION_MS))).toBeLessThan(15_000);
    }
  });

  it("a router copy paused in the router (disabled_upstream) is skipped in favor of the next routable account for both auto and user turns, and even when pinned directly", async () => {
    const A4_VIA = "anthropic:via:cliproxy:a4";
    poolsStore.writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [A2_VIA, A4_VIA, DIRECT_D1],
      strategy: { kind: "inherit" },
    });
    const base = makeLocalStore();
    const store = makeLocalStore({
      profiles: { ...base.profiles, [A4_VIA]: routerCopy("a4", "D4 G1", "disabled_upstream") },
      accountPlace: { ...base.accountPlace, [A4_VIA]: "routable" },
      arcUse: { ...base.arcUse, [A4_VIA]: { allowed: true, by: "operator", at: "2026-12-10T10:00:00Z" } },
    });

    // Unpinned (auto) turn: a2 hits 429 -> skips router-paused a4 -> lands on DIRECT_D1.
    await writeAuthStore(store);
    const autoAttempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      autoAttempted.push(pid);
      return makeAttemptResult(pid === A2_VIA ? makeErrorAssistant(CLIPROXY_429_BODY) : makeOkAssistant());
    });
    await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      pickedModel: true,
      agentDir: tmpDir,
      poolId: "g1",
      fallbacksOverride: [],
      runId: "run-g1-auto-skip-off-in-router",
      run: (provider, model, runOptions) =>
        runEmbeddedPiAgent({
          sessionId: "sess-g1-auto-move",
          sessionKey: "agent:local-dev:subagent:a2a-g1-auto-move",
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "keep writing",
          provider,
          model,
          authProfileId: A2_VIA,
          authProfileIdSource: "auto",
          poolId: "g1",
          ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
          timeoutMs: 10_000,
          runId: "run-g1-auto-skip-off-in-router",
        }),
    });
    expect(autoAttempted).toEqual([A2_VIA, DIRECT_D1]);

    // Pinned (user) turn on a2: allowed includes the pool's accounts (no pinned-only special case); shared order drops a4.
    await writeAuthStore(store);
    const allowed = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A2_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    expect(allowed).toEqual([A2_VIA, A4_VIA, DIRECT_D1]);
    const pinnedAttempted = await runPinnedTurn({ allowed, runId: "run-g1-skip-off-in-router", failOn: [A2_VIA] });
    expect(pinnedAttempted).toEqual([A2_VIA, DIRECT_D1]);

    // Pinned (user) turn directly on router-paused a4: never sends a call to a4; moves to healthy sibling in the pool.
    await writeAuthStore(store);
    const allowedPinnedA4 = resolvePinnedTurnAllowedProfiles({
      store,
      profileId: A4_VIA,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
    });
    const pinnedA4Attempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      pinnedA4Attempted.push(pid);
      return makeAttemptResult(makeOkAssistant());
    });
    await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      pickedModel: true,
      agentDir: tmpDir,
      poolId: "g1",
      namedProfileId: A4_VIA,
      ...(allowedPinnedA4 ? { primaryAllowedProfileIds: allowedPinnedA4 } : {}),
      fallbacksOverride: [],
      runId: "run-g1-pinned-a4-paused",
      run: (provider, model, runOptions) =>
        runEmbeddedPiAgent({
          sessionId: "sess-g1-pinned-a4",
          sessionKey: "agent:local-dev:subagent:a2a-g1-pinned-a4",
          sessionFile,
          workspaceDir,
          agentDir: tmpDir,
          config: cfg,
          prompt: "keep writing",
          provider,
          model,
          authProfileId: A4_VIA,
          authProfileIdSource: "user",
          poolId: "g1",
          ...(runOptions?.allowedProfileIds !== undefined ? { allowedProfileIds: runOptions.allowedProfileIds } : {}),
          timeoutMs: 10_000,
          runId: "run-g1-pinned-a4-paused",
        }),
    });
    expect(pinnedA4Attempted).not.toContain(A4_VIA);
    expect(pinnedA4Attempted).toEqual([A2_VIA]);
  });

  /** A turn pinned to a2 in g1, through the real fallback walk and runner; the accounts in `failOn` answer the real 429. */
  async function runPinnedTurn(params: {
    allowed: string[] | undefined;
    runId: string;
    failOn: readonly string[];
  }): Promise<string[]> {
    const attempted: string[] = [];
    runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
      const pid = (rawParams as { authProfileId?: string }).authProfileId ?? "unknown";
      attempted.push(pid);
      return makeAttemptResult(params.failOn.includes(pid) ? makeErrorAssistant(CLIPROXY_429_BODY) : makeOkAssistant());
    });
    await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      pickedModel: true,
      agentDir: tmpDir,
      poolId: "g1",
      namedProfileId: A2_VIA,
      ...(params.allowed ? { primaryAllowedProfileIds: params.allowed } : {}),
      fallbacksOverride: [],
      runId: params.runId,
      run: (provider, model, runOptions) =>
        runEmbeddedPiAgent({
          sessionId: "sess-local-writer",
          sessionKey: "agent:local-dev:subagent:a2a-g1-writer",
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
          runId: params.runId,
        }),
    });
    return attempted;
  }
});
