/**
 * End-to-end verification that decision-model wire failures (out-of-credits,
 * auth rejections) record onto the real auth-profile store so `providers.health`
 * surfaces the existing Dashboard "Needs attention" card and subsequent calls
 * skip the depleted account, while automatic calls fail over immediately.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { buildProviderHealthSnapshot } from "../gateway/server-methods/provider-health.js";
import { googleDecisionsAdapter } from "./google-adapter.js";
import { judge, productionDeps, resolveJudgementTarget } from "./service.js";
import type { JudgementAdapter } from "./types.js";
import { typeSafeEnvelopeAdapter } from "./typesafe-adapter.js";

const questions: JudgementQuestions = {
  needed: { type: "noul", instructions: "Does the agent need this item?" },
};
const state = { brief: "Find the auth failure handling" };

const TYPESAFE_NO_CREDITS_BODY = {
  detail: {
    error_type: "insufficient_credits",
    message:
      "Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
  },
};

describe("judge wire failures feed auth-profiles and providers.health", () => {
  let root: string;
  let agentDir: string;
  let previousSingleStore: string | undefined;

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, ...store }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-billing-health-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  type MockAdapter = Omit<JudgementAdapter, "judge"> & { judge: Mock<JudgementAdapter["judge"]> };

  function backupAdapter(): MockAdapter {
    return {
      provider: "openai",
      supports: ["choice", "score", "noul"],
      judge: vi.fn<JudgementAdapter["judge"]>(async ({ model }) => ({
        model,
        answers: { needed: { type: "noul" as const, noul: 0.88 } },
      })),
    };
  }

  it.each([402, 429])(
    "benches TypeSafe with billing, surfaces the Needs-attention card, and fails over on HTTP %s out-of-credits",
    async (status) => {
      writeAuthStore({
        profiles: {
          "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-test-key" },
          "openai:default": { type: "api_key", provider: "openai", key: "oa-test-key" },
        },
      });
      const fetchFn = vi.fn(
        async () => new Response(JSON.stringify(TYPESAFE_NO_CREDITS_BODY), { status }),
      ) as unknown as typeof fetch;
      const openai = backupAdapter();
      const baseDeps = productionDeps({ agentDir });
      const deps = {
        ...baseDeps,
        chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna"],
        adapters: [typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" }), openai],
        resolveBaseUrl: (provider: string) =>
          provider === "typesafe" ? "https://api.typesafe.ai/v1" : "https://api.openai.com/v1",
        fetchFn,
        sleep: async () => {},
      };

      const result = await judge({ state, questions, agentDir }, deps);
      expect(result).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
      expect(openai.judge).toHaveBeenCalledOnce();

      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(agentDir);
      const stats = store.usageStats?.["typesafe:default"];
      expect(stats?.disabledReason).toBe("billing");
      expect(typeof stats?.disabledUntil).toBe("number");
      expect((stats?.disabledUntil ?? 0) > Date.now()).toBe(true);

      // Existing Dashboard "Needs attention" card reads providers.health issues where attention === true.
      const health = buildProviderHealthSnapshot(store, Date.now());
      expect(health.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            profileId: "typesafe:default",
            provider: "typesafe",
            reason: "billing",
            severity: "error",
            title: "TypeSafe credits exhausted",
            action: "add_credits",
            attention: true,
            source: "disabled",
            stateReason: "billing",
          }),
        ]),
      );

      // Subsequent resolution skips the now-benched TypeSafe account automatically.
      const nextDeps = {
        ...productionDeps({ agentDir }),
        chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna"],
        adapters: [typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" }), openai],
      };
      expect(resolveJudgementTarget({ agentDir }, nextDeps)).toEqual({
        provider: "openai",
        model: "gpt-6-luna",
      });
    },
  );

  it("benches TypeSafe on 401 auth rejection and surfaces credentials-rejected in providers.health", async () => {
    writeAuthStore({
      profiles: {
        "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-bad-key" },
      },
    });
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: { error_type: "authentication_error", message: "Invalid API key" } }), {
          status: 401,
        }),
    ) as unknown as typeof fetch;
    const deps = {
      ...productionDeps({ agentDir }),
      chain: () => ["typesafe/jev-1.13.0"],
      adapters: [typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" })],
      resolveBaseUrl: () => "https://api.typesafe.ai/v1",
      fetchFn,
      sleep: async () => {},
    };

    await expect(judge({ state, questions, agentDir }, deps)).rejects.toMatchObject({ kind: "auth", status: 401 });

    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(agentDir);
    const health = buildProviderHealthSnapshot(store, Date.now());
    expect(health.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          profileId: "typesafe:default",
          provider: "typesafe",
          reason: "auth",
          severity: "error",
          title: "TypeSafe credentials rejected",
          attention: true,
        }),
      ]),
    );
  });

  it("fails over on transient 503 without benching the healthy TypeSafe account", async () => {
    writeAuthStore({
      profiles: {
        "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-ok-key" },
        "openai:default": { type: "api_key", provider: "openai", key: "oa-test-key" },
      },
    });
    const fetchFn = vi.fn(async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const openai = backupAdapter();
    const deps = {
      ...productionDeps({ agentDir }),
      chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna"],
      adapters: [typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" }), openai],
      resolveBaseUrl: (provider: string) =>
        provider === "typesafe" ? "https://api.typesafe.ai/v1" : "https://api.openai.com/v1",
      fetchFn,
      sleep: async () => {},
    };

    const result = await judge({ state, questions, agentDir, retries: false }, deps);
    expect(result).toMatchObject({ provider: "openai", model: "gpt-6-luna" });

    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(agentDir);
    expect(store.usageStats?.["typesafe:default"]?.disabledUntil).toBeUndefined();
    expect(store.usageStats?.["typesafe:default"]?.cooldownUntil).toBeUndefined();
    expect(buildProviderHealthSnapshot(store, Date.now()).issues).toEqual([]);
  });

  it("benches HTTP 402 as billing even when the vendor message has no billing keywords", async () => {
    writeAuthStore({
      profiles: {
        "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-test-key" },
      },
    });
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ detail: { message: "Organization balance empty" } }), { status: 402 }),
    ) as unknown as typeof fetch;
    const deps = {
      ...productionDeps({ agentDir }),
      chain: () => ["typesafe/jev-1.13.0"],
      adapters: [typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" })],
      resolveBaseUrl: () => "https://api.typesafe.ai/v1",
      fetchFn,
      sleep: async () => {},
    };

    await expect(judge({ state, questions, agentDir }, deps)).rejects.toMatchObject({
      kind: "account",
      status: 402,
      billing: true,
    });

    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(agentDir);
    expect(store.usageStats?.["typesafe:default"]?.disabledReason).toBe("billing");
    expect(buildProviderHealthSnapshot(store, Date.now()).issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ profileId: "typesafe:default", reason: "billing" })]),
    );
  });

  it("does not bench Google quota_exceeded or region failed_precondition as billing, while payment_required does", async () => {
    const googleAdapter = googleDecisionsAdapter({ provider: "google", vendor: "Google" });
    const runGoogle = async (status: number, body: unknown) => {
      writeAuthStore({
        profiles: {
          "google:default": { type: "api_key", provider: "google", key: "goog-test-key" },
          "openai:default": { type: "api_key", provider: "openai", key: "oa-test-key" },
        },
      });
      const fetchFn = vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
      const openai = backupAdapter();
      const deps = {
        ...productionDeps({ agentDir }),
        chain: () => ["google/gemini-decision-1", "openai/gpt-6-luna"],
        adapters: [googleAdapter, openai],
        resolveBaseUrl: (provider: string) =>
          provider === "google" ? "https://generativelanguage.googleapis.com/v1beta" : "https://api.openai.com/v1",
        fetchFn,
        sleep: async () => {},
      };
      const result = await judge({ state, questions, agentDir }, deps);
      expect(result).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
      clearRuntimeAuthProfileStoreSnapshots();
      return ensureAuthProfileStore(agentDir);
    };

    // 429 quota_exceeded: fails over; never benched as 5 h billing (D-dc7429a35127).
    const quotaStore = await runGoogle(429, {
      error: { code: "quota_exceeded", message: "Quota exceeded for quota metric." },
    });
    expect(quotaStore.usageStats?.["google:default"]?.disabledReason).toBeUndefined();
    expect(
      buildProviderHealthSnapshot(quotaStore, Date.now()).issues.find((i) => i.profileId === "google:default")?.reason,
    ).not.toBe("billing");

    // 400 FAILED_PRECONDITION (region block): fails over; no bench at all.
    const regionStore = await runGoogle(400, {
      error: { status: "FAILED_PRECONDITION", message: "User location is not supported for the API use." },
    });
    expect(regionStore.usageStats?.["google:default"]?.disabledUntil).toBeUndefined();
    expect(regionStore.usageStats?.["google:default"]?.cooldownUntil).toBeUndefined();

    // 402 payment_required: benches as billing and surfaces the Needs-attention card.
    const billingStore = await runGoogle(402, {
      error: { code: "payment_required", message: "Payment required." },
    });
    expect(billingStore.usageStats?.["google:default"]?.disabledReason).toBe("billing");
    expect(buildProviderHealthSnapshot(billingStore, Date.now()).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          profileId: "google:default",
          reason: "billing",
          attention: true,
        }),
      ]),
    );
  });
});
