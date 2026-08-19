import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { buildProviderHealthSnapshot, providerHealthHandlers } from "./provider-health.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  probeProviderAccount: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../../agents/providers/account-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-probe.js")>()),
  probeProviderAccount: mocks.probeProviderAccount,
}));

const NOW = Date.now();

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "zai:default": {
        type: "api_key",
        provider: "zai",
        key: "test",
        metadata: { displayName: "Primary Z.AI" },
      },
      "openai-codex:default": {
        type: "oauth",
        provider: "openai-codex",
        access: "test",
        refresh: "test",
        expires: NOW + 60_000,
      },
      "anthropic:old": { type: "api_key", provider: "anthropic", key: "test" },
      "google:default": { type: "api_key", provider: "google", key: "test" },
    },
    usageStats: {
      "zai:default": {
        disabledUntil: NOW + 60_000,
        disabledReason: "billing",
        failureCounts: { billing: 1 },
        lastFailureAt: NOW - 1_000,
      },
      "openai-codex:default": {
        cooldownUntil: NOW + 30_000,
        failureCounts: { auth: 1 },
      },
      "anthropic:old": {
        disabledUntil: NOW - 1,
        disabledReason: "billing",
      },
    },
  };
}

type Result = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function invoke(method: "providers.health" | "providers.probe", params = {}) {
  let result: Result | undefined;
  const handler = providerHealthHandlers[method];
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result = { ok, payload, error } as Result;
    },
  } as never);
  if (!result) throw new Error("handler did not respond");
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store());
});

describe("provider health RPC", () => {
  it("projects active router state and filters expired windows", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW);
    expect(snapshot.issues).toHaveLength(2);
    expect(snapshot.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: "zai:default", reason: "billing" }),
        expect.objectContaining({ profileId: "openai-codex:default", reason: "auth" }),
      ]),
    );
    expect(snapshot.issues.find((issue) => issue.profileId === "zai:default")).toMatchObject({
      title: "Z.AI balance exhausted",
      action: "add_credits",
      source: "disabled",
      label: "Primary Z.AI",
    });
  });

  it("serves the health snapshot without calling a provider", async () => {
    const result = await invoke("providers.health");
    expect(result.ok).toBe(true);
    expect((result.payload as { issues: unknown[] }).issues).toHaveLength(2);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });

  it.each([
    "anthropic",
    "github-copilot",
    "google-gemini-cli",
    "kimi",
    "kimi-code",
    "kimi-coding",
    "minimax-portal",
    "openai-codex",
    "openrouter",
    "radius",
    "xai",
    "qwen-portal",
    "chutes",
    "operator-plugin-oauth",
  ])("projects an expired terminal %s OAuth profile as permanently signed out", (provider) => {
    const profileId = `${provider}:expired`;
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider,
            access: "expired-access",
            refresh: "dead-refresh",
            expires: NOW - 1,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind: "terminal",
              attemptCount: 1,
              failedAt: NOW - 500,
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        profileId,
        provider,
        credentialType: "oauth",
        reason: "auth_permanent",
        source: "oauth_refresh",
        action: "reconnect",
        lastFailureAt: NOW - 500,
      }),
    ]);
    expect(snapshot.issues[0]).not.toHaveProperty("until");
  });

  it.each([
    ["terminal failure while access remains valid", "terminal", NOW + 60_000],
    ["transient failure after access expires", "transient", NOW - 1],
  ] as const)("does not sign out a profile for a %s", (_label, kind, expires) => {
    const profileId = "custom-oauth:account";
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "custom-oauth",
            access: "access",
            refresh: "refresh",
            expires,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind,
              attemptCount: 1,
              failedAt: NOW - 500,
              ...(kind === "transient" ? { retryAt: NOW + 60_000 } : {}),
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([]);
  });

  it("projects an expired durable in-flight checkpoint as signed out", () => {
    const profileId = "custom-oauth:account";
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "custom-oauth",
            access: "expired-access",
            refresh: "refresh",
            expires: NOW - 1,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind: "in_flight",
              attemptId: "orphaned-attempt",
              attemptCount: 1,
              failedAt: NOW - 500,
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        profileId,
        reason: "auth_permanent",
        source: "oauth_refresh",
        stateReason: "in_flight",
        action: "reconnect",
      }),
    ]);
  });

  it("returns a structured probe issue from the canonical reason", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "zai:default",
      status: "billing",
      reason: "billing",
      error: "429 Insufficient balance. Please recharge.",
      latencyMs: 10,
    });
    const result = await invoke("providers.probe", {
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "zai:default",
    });
    expect(result.ok).toBe(true);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 16 }),
    );
    expect((result.payload as { result: { issue: ProviderIssueLike } }).result.issue).toMatchObject(
      {
        reason: "billing",
        title: "Z.AI balance exhausted",
        action: "add_credits",
      },
    );
  });

  it("rejects a profile from another provider", async () => {
    const result = await invoke("providers.probe", {
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "openai-codex:default",
    });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/does not belong/);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });

  it("accepts the shared Google AI Studio provider aliases but not Vertex", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "gemini",
      model: "gemini/gemini-test",
      profileId: "google:default",
      status: "ok",
      latencyMs: 10,
    });

    const aliasResult = await invoke("providers.probe", {
      provider: "google",
      model: "gemini/gemini-test",
      profileId: "google:default",
    });
    expect(aliasResult.ok).toBe(true);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "gemini",
        profileId: "google:default",
      }),
    );

    mocks.probeProviderAccount.mockClear();
    const vertexResult = await invoke("providers.probe", {
      provider: "google-vertex",
      model: "gemini/gemini-test",
      profileId: "google:default",
    });
    expect(vertexResult.ok).toBe(false);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });
});

type ProviderIssueLike = { reason: string; title: string; action: string };
