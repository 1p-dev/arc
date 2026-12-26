import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import {
  CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS,
  clearCliProxyConnectionHealth,
} from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { __testing as rotationTesting, runWithAuthProfileRotation } from "../auth-profile-rotation.js";
import { getActiveModelCooldown } from "../auth-profiles/model-cooldowns.js";
import { placeSessionAccount } from "../auth-profiles/place-session-account.js";
import { RecentPlacements } from "../auth-profiles/placement-recent.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import {
  clearVirtualAccountFailureTracesForTests,
  createOutboundTransportStreamWrapper,
  OutboundTransportError,
  prepareOutboundStreamCall,
} from "../providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountFailureTrace,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { createProviderAccountFailureReporter } from "./provider-account-failure.js";

const ROUTER_CLIENT_KEY = "router-client-test-value"; // secret-scan-ok
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } as const;

function makeGeminiRouterStore(opts: { optInArcUse?: boolean } = { optInArcUse: true }): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: ROUTER_CLIENT_KEY,
      },
      "google-antigravity:via:cliproxy:a2": {
        type: "api_key",
        provider: "google-antigravity",
        key: ROUTER_CLIENT_KEY,
        accountKind: "subscription",
        servedModels: ["gemini-4-neon-high"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "antigravity-d1.json",
          label: "CLIProxyAPI",
        },
      },
      "google-antigravity:via:cliproxy:a8": {
        type: "api_key",
        provider: "google-antigravity",
        key: ROUTER_CLIENT_KEY,
        accountKind: "subscription",
        servedModels: ["gemini-4-neon-high"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a8",
          ref: "antigravity-d2.json",
          label: "CLIProxyAPI",
        },
      },
    },
    ...(opts.optInArcUse !== false
      ? {
          arcUse: {
            "google-antigravity:via:cliproxy:a2": ARC_USE_ON,
            "google-antigravity:via:cliproxy:a8": ARC_USE_ON,
          },
        }
      : {}),
    usageStats: {},
  };
}

const GEMINI_MODEL = {
  id: "gemini-4-neon-high",
  name: "Gemini 4 Neon High",
  api: "openai-completions",
  provider: "google-antigravity",
  baseUrl: "http://127.0.0.1:8317/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_384,
} as unknown as Model<Api>;

const CODEX_MODEL = { ...GEMINI_MODEL, id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai-codex" } as Model<Api>;

/** The same two router accounts on a provider whose terms allow moving between accounts, as Google Antigravity's don't. */
function makeCodexRouterStore(): AuthProfileStore {
  const account = (prefix: string, ref: string) => ({
    type: "api_key" as const,
    provider: "openai-codex",
    key: ROUTER_CLIENT_KEY,
    accountKind: "subscription" as const,
    servedModels: ["gpt-6.2-sol"],
    servedKinds: ["chat" as const],
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix, ref, label: "CLIProxyAPI" },
  });
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
      "openai-codex:via:cliproxy:a2": account("a2", "codex-1.json"),
      "openai-codex:via:cliproxy:a8": account("a8", "codex-2.json"),
    },
    usageStats: {},
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "via-router-failover-hotfix-"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  clearVirtualAccountFailureTracesForTests();
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
});

afterEach(() => {
  rotationTesting.setDepsForTest(null);
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  clearVirtualAccountFailureTracesForTests();
  setRoutingDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("router 429 cooldown, same-turn sibling rotation, and hold self-renewal guards", () => {
  /**
   * One turn whose first account, a2, answers 429 `model_cooldown`. Checks what holds on every provider: only a2 is
   * cooled, for that model and until its reset time, and a later pick goes to a8. Returns how the turn itself went.
   */
  async function runTurnWithA2Cooling(store: AuthProfileStore, model: Model<Api>) {
    const a2 = `${model.provider}:via:cliproxy:a2`;
    const a8 = `${model.provider}:via:cliproxy:a8`;
    saveAuthProfileStore(store, tempDir);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [a2, a8],
      strategy: { kind: "inherit" },
    });

    const now = 1_765_000_000_000;
    const expectedResetSec = 94 * 3600;
    const a2Body = `429 ${JSON.stringify({
      error: {
        code: "model_cooldown",
        message: `All credentials for model ${model.id} are cooling down`,
        reset_seconds: expectedResetSec,
      },
    })}`;
    const attemptedProfiles: string[] = [];

    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => store,
      getApiKeyForModel: async ({ profileId }) => ({
        apiKey: ROUTER_CLIENT_KEY,
        profileId,
        source: "profile",
        mode: "api-key",
      }),
      prepareProviderRuntimeAuth: async () => undefined,
    });

    const outcome = await runWithAuthProfileRotation({
      model,
      agentDir: tempDir,
      fallback: { apiKey: ROUTER_CLIENT_KEY },
      now: () => now,
      attempt: async (binding) => {
        const pid = binding.profileId!;
        attemptedProfiles.push(pid);
        let capturedTrace: VirtualAccountFailureTrace | undefined;
        const wrapped = createOutboundTransportStreamWrapper(
          ((_m: unknown, _ctx: unknown, _opts: unknown) => {
            if (pid === a2) {
              return {
                result: async () => ({
                  role: "assistant",
                  stopReason: "error",
                  errorMessage: a2Body,
                }),
              };
            }
            return {
              result: async () => ({
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "ok from a8" }],
              }),
            };
          }) as never,
          {
            store,
            profileId: pid,
            kind: "chat",
            baseUrl: "http://127.0.0.1:8317",
            now: () => now,
            onFailureTrace: (trace) => {
              capturedTrace = trace;
            },
          },
        );
        const stream = wrapped(
          model,
          { messages: [] } as never,
          { apiKey: binding.apiKey } as never, // secret-scan-ok
        ) as {
          result: () => Promise<{ stopReason: string; errorMessage?: string }>;
        };
        const msg = await stream.result();
        if (msg.stopReason === "error") {
          expect(capturedTrace?.status).toBe(429);
          expect(capturedTrace?.retryAfterSec).toBe(expectedResetSec);
          throw new Error(msg.errorMessage);
        }
        return pid;
      },
    }).then(
      (servedBy) => ({ servedBy, error: undefined }),
      (error: unknown) => ({ servedBy: undefined, error }),
    );

    // Router connection stayed healthy (never marked connection_unreachable).
    const adapter = createCliProxyVirtualAccountAdapter();
    expect(adapter.connectionHealth("cliproxy:default", now).healthy).toBe(true);

    // Only a2 got the per-model cooldown with the exact 94 h reset time; a8 is untouched.
    const a2Cooldown = getActiveModelCooldown(store, a2, model.id, now);
    expect(a2Cooldown?.until).toBe(now + expectedResetSec * 1000);
    expect(a2Cooldown?.reason).toBe("model_cooldown");
    expect(getActiveModelCooldown(store, a8, model.id, now)).toBeUndefined();

    // Next turn / fresh placement skips a2 and goes straight to a8.
    const nextPick = selectAuthProfile({
      store,
      provider: model.provider,
      modelId: model.id,
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      now: now + 60_000,
    });
    expect(nextPick.profileId).toBe(a8);

    const placed = placeSessionAccount({
      store,
      provider: model.provider,
      modelId: model.id,
      now: now + 60_000,
      deps: {
        usageOf: () => undefined,
        profileOf: () => undefined,
        recent: new RecentPlacements(),
        requestRead: () => {},
      },
    });
    expect(placed).toBe(a8);
    return { ...outcome, attemptedProfiles, a2, a8, a2Body };
  }

  it("cools only a2 for its model with its reset time, uses sibling a8 in the same turn, and skips a2 on later turns", async () => {
    const turn = await runTurnWithA2Cooling(makeCodexRouterStore(), CODEX_MODEL);
    // Sibling a8 served in the SAME turn.
    expect(turn.error).toBeUndefined();
    expect(turn.attemptedProfiles).toEqual([turn.a2, turn.a8]);
    expect(turn.servedBy).toBe(turn.a8);
  });

  it("ends the turn with a2's limit, and never asks a8, where the provider allows no move between accounts", async () => {
    const turn = await runTurnWithA2Cooling(makeGeminiRouterStore(), GEMINI_MODEL);
    expect(turn.attemptedProfiles).toEqual([turn.a2]);
    expect(turn.servedBy).toBeUndefined();
    expect((turn.error as Error).message).toBe(turn.a2Body);
  });

  it("never renews a router connection hold when OutboundTransportError(connection_unhealthy) is reported back", async () => {
    const store = makeGeminiRouterStore();
    saveAuthProfileStore(store, tempDir);
    const t0 = 1_765_000_000_000;
    const adapter = createCliProxyVirtualAccountAdapter();

    // 1. Trigger a real transport failure at t0 -> 20 s hold until t0 + 20_000.
    const netReporter = createProviderAccountFailureReporter({
      provider: "google-antigravity",
      profileId: "google-antigravity:via:cliproxy:a2",
      modelId: "gemini-4-neon-high",
      store,
      agentDir: tempDir,
      now: () => t0,
    });
    const netErr = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8317"), { code: "ECONNREFUSED" });
    const netVerdict = await netReporter.report(netErr);
    const expectedUntil = t0 + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS;
    expect(netVerdict.connectionUnreachable).toEqual({
      connectionProfileId: "cliproxy:default",
      holdUntil: expectedUntil,
    });

    // 2. At t0 + 10_000, prepareOutboundStreamCall throws OutboundTransportError("connection_unhealthy").
    const t10 = t0 + 10_000;
    let thrown: unknown;
    try {
      prepareOutboundStreamCall(
        GEMINI_MODEL,
        { apiKey: ROUTER_CLIENT_KEY },
        {
          store,
          profileId: "google-antigravity:via:cliproxy:a8",
          kind: "chat",
          baseUrl: "http://127.0.0.1:8317",
          now: () => t10,
        },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OutboundTransportError);
    expect((thrown as OutboundTransportError).reason).toBe("connection_unhealthy");

    // 3. Reporting that refusal back MUST NOT extend the hold past t0 + 20_000.
    const refusalReporter = createProviderAccountFailureReporter({
      provider: "google-antigravity",
      profileId: "google-antigravity:via:cliproxy:a8",
      modelId: "gemini-4-neon-high",
      store,
      agentDir: tempDir,
      now: () => t10,
    });
    const refusalVerdict = await refusalReporter.report(thrown);
    expect(refusalVerdict.shouldRotate).toBe(true);
    expect(refusalVerdict.connectionUnreachable).toEqual({
      connectionProfileId: "cliproxy:default",
      holdUntil: expectedUntil,
    });
    expect(adapter.connectionHealth("cliproxy:default", t10)).toMatchObject({
      healthy: false,
      until: expectedUntil,
    });
    expect(adapter.connectionHealth("cliproxy:default", expectedUntil + 1).healthy).toBe(true);
  });

  it("skips a cooled openai-codex:via:cliproxy:a6 (account- or model-level) and chooses the next eligible account or fallback model", async () => {
    const now = 1_765_000_000_000;
    const resetAt = now + 4 * 3_600_000; // 4 h out (like 13:44 Malta)
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: ROUTER_CLIENT_KEY,
        },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key",
          provider: "openai-codex",
          key: ROUTER_CLIENT_KEY,
          accountKind: "subscription",
          servedModels: ["gpt-6.2-sol"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "codex-1.json",
            label: "CLIProxyAPI",
          },
        },
        "openai-codex:via:cliproxy:a7": {
          type: "api_key",
          provider: "openai-codex",
          key: ROUTER_CLIENT_KEY,
          accountKind: "subscription",
          servedModels: ["gpt-6.2-sol"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a7",
            ref: "codex-2.json",
            label: "CLIProxyAPI",
          },
        },
      },
      usageStats: {
        "openai-codex:via:cliproxy:a6": {
          usageCooldownUntil: resetAt,
          usageCooldownReason: "5h-limit",
        },
      },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["openai-codex:via:cliproxy:a6", "openai-codex:via:cliproxy:a7"],
      strategy: { kind: "inherit" },
    });

    // Account-level usage cooldown skips a6 and picks a7.
    expect(
      selectAuthProfile({
        store,
        provider: "openai-codex",
        modelId: "gpt-6.2-sol",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now,
      }).profileId,
    ).toBe("openai-codex:via:cliproxy:a7");

    // Model-level cooldown alone also skips a6 in both selectAuthProfile and placeSessionAccount.
    store.usageStats = {
      "openai-codex:via:cliproxy:a6": {
        modelCooldowns: {
          "gpt-6.2-sol": { until: resetAt, reason: "model_cooldown" },
        },
      },
    };
    expect(
      selectAuthProfile({
        store,
        provider: "openai-codex",
        modelId: "gpt-6.2-sol",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now,
      }).profileId,
    ).toBe("openai-codex:via:cliproxy:a7");
    expect(
      placeSessionAccount({
        store,
        provider: "openai-codex",
        modelId: "gpt-6.2-sol",
        now,
        deps: {
          usageOf: () => undefined,
          profileOf: () => undefined,
          recent: new RecentPlacements(),
          requestRead: () => {},
        },
      }),
    ).toBe("openai-codex:via:cliproxy:a7");
  });
});

describe("runWithModelFallback — model-level cooldown skipping vs sibling rotation (D-1203 §3)", () => {
  it("skips a primary model when its only account has a future modelCooldown, and stays on the model when a sibling is healthy", async () => {
    const now = 1_765_000_000_000;
    const resetAt = now + 4 * 3_600_000;
    const realDateNow = Date.now;
    Date.now = vi.fn(() => now);
    try {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
          "openai-codex:via:cliproxy:a6": {
            type: "api_key",
            provider: "openai-codex",
            key: ROUTER_CLIENT_KEY,
            accountKind: "subscription",
            servedModels: ["gpt-6.2-sol"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a6",
              ref: "codex-1.json",
              label: "CLIProxyAPI",
            },
          },
          "google-antigravity:via:cliproxy:a2": {
            type: "api_key",
            provider: "google-antigravity",
            key: ROUTER_CLIENT_KEY,
            accountKind: "subscription",
            servedModels: ["gemini-4-neon-high"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a2",
              ref: "antigravity-d1.json",
              label: "CLIProxyAPI",
            },
          },
          "google-antigravity:via:cliproxy:a8": {
            type: "api_key",
            provider: "google-antigravity",
            key: ROUTER_CLIENT_KEY,
            accountKind: "subscription",
            servedModels: ["gemini-4-neon-high"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a8",
              ref: "antigravity-d2.json",
              label: "CLIProxyAPI",
            },
          },
        },
        usageStats: {
          "openai-codex:via:cliproxy:a6": {
            modelCooldowns: {
              "gpt-6.2-sol": { until: resetAt, reason: "model_cooldown" },
            },
          },
          "google-antigravity:via:cliproxy:a2": {
            modelCooldowns: {
              "gemini-4-neon-high": { until: resetAt, reason: "model_cooldown" },
            },
          },
        },
        arcUse: {
          "google-antigravity:via:cliproxy:a2": ARC_USE_ON,
          "google-antigravity:via:cliproxy:a8": ARC_USE_ON,
        },
      };
      saveAuthProfileStore(store, tempDir);
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [
          "openai-codex:via:cliproxy:a6",
          "google-antigravity:via:cliproxy:a2",
          "google-antigravity:via:cliproxy:a8",
        ],
        strategy: { kind: "inherit" },
      });

      const { runWithModelFallback, _probeThrottleInternals } = await import("../model-fallback.js");
      _probeThrottleInternals.lastProbeAttempt.clear();

      const dispatched: string[] = [];
      const res = await runWithModelFallback({
        cfg: {} as PlayerOneConfig,
        provider: "openai-codex",
        model: "gpt-6.2-sol",
        agentDir: tempDir,
        fallbacksOverride: ["google-antigravity/gemini-4-neon-high"],
        run: async (provider, model) => {
          dispatched.push(`${provider}/${model}`);
          return "served";
        },
      });

      // openai-codex/gpt-6.2-sol had ONLY a6 (model-cooled until +4h) -> skipped without probing!
      // google-antigravity/gemini-4-neon-high had a2 cooled BUT sibling a8 healthy -> NOT skipped!
      expect(dispatched).toEqual(["google-antigravity/gemini-4-neon-high"]);
      expect(res.provider).toBe("google-antigravity");
      expect(res.model).toBe("gemini-4-neon-high");
      expect(res.attempts[0]).toMatchObject({
        provider: "openai-codex",
        model: "gpt-6.2-sol",
        reason: "rate_limit",
        until: resetAt,
      });
    } finally {
      Date.now = realDateNow;
    }
  });

  it("verdict is not_used_in_arc when both google-antigravity siblings have no arcUse setting", () => {
    const store = makeGeminiRouterStore({ optInArcUse: false });
    const now = 1_765_000_000_000;
    const pool = {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["google-antigravity:via:cliproxy:a2", "google-antigravity:via:cliproxy:a8"],
      strategy: { kind: "inherit" as const },
    };
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "google-antigravity", model: "gemini-4-neon-high" },
        poolId: pool.id,
        caller: "automatic",
        now,
      },
      {
        store,
        providers: [],
        readPool: (id) => (id === pool.id ? pool : undefined),
        readLegacyProviderOrder: () => [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
        getAdapter: () => ({ connectionHealth: () => ({ healthy: true }) }),
        now: () => now,
      },
    );
    expect(verdict.reason).toBe("not_used_in_arc");
    expect(verdict.automatic).toBe(false);
    expect(verdict.pickable).toBe(false);
    expect(verdict.readyProfiles).toEqual([]);
  });
});
