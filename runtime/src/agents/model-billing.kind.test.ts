import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  accountKindOfProfile,
  accountKindServed,
  accountKindServingKind,
  billingPhraseOfAccount,
  billingPhraseServingKind,
  isSubscriptionServed,
  ownerBillingPhraseOfProvider,
  providerDrawsPaidExtra,
} from "./model-billing.js";
import { isSubscriptionServedByStore } from "./subscription-served.js";

const HOUR = 60 * 60 * 1000;

// A kind's rows bill as the account that SERVES the kind, never as the provider's best account. mai's xAI: the
// SuperGrok sign-in serves chat, describing images and reading PDFs; making images and transcription run on the key.
const xai: AuthProfileStore = {
  version: 1,
  profiles: {
    "xai:default": { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: Date.now() + HOUR },
    "xai:api-key": { type: "api_key", provider: "xai", key: "xai-key" }, // secret-scan-ok: inert fixture
  },
};

describe("the account kind a use bills as", () => {
  it("is the key's for a kind only the key serves, though the provider reads as a subscription", async () => {
    await withStateDirEnv("model-billing-kind-", async () => {
      saveAuthProfileStore(xai);
      expect(accountKindServed("xai")).toBe("subscription");
      expect(accountKindServingKind("xai", "image-generation")).toBe("api");
      expect(accountKindServingKind("xai", "transcription")).toBe("api");
      expect(accountKindServingKind("xai", "web-search")).toBe("api");
    });
  });

  it("is the sign-in's for the kinds it serves", async () => {
    await withStateDirEnv("model-billing-kind-plan-", async () => {
      saveAuthProfileStore(xai);
      for (const kind of ["chat", "image-description", "pdf-reading"] as const) {
        expect(accountKindServingKind("xai", kind), kind).toBe("subscription");
      }
    });
  });

  it("is the key's when only a sign-in is stored and it does not serve the kind", async () => {
    await withStateDirEnv("model-billing-kind-signin-only-", async () => {
      saveAuthProfileStore({ version: 1, profiles: { "xai:default": xai.profiles["xai:default"] } });
      expect(accountKindServingKind("xai", "transcription")).toBe("api");
    });
  });

  it("is the provider's own answer when no account is stored for it", async () => {
    await withStateDirEnv("model-billing-kind-none-", async () => {
      saveAuthProfileStore({ version: 1, profiles: {} });
      expect(accountKindServingKind("xai", "image-generation")).toBe(accountKindServed("xai"));
    });
  });

  it("skips accounts switched off in Arc so an off sign-in never masks a pay-per-use key (T-1207)", async () => {
    await withStateDirEnv("model-billing-arc-use-off-", async () => {
      const store: AuthProfileStore = {
        ...xai,
        arcUse: {
          "xai:default": { allowed: false, by: "operator", at: "2026-12-07T11:51:40.000Z" },
        },
      };
      saveAuthProfileStore(store);
      expect(accountKindServingKind("xai", "chat")).toBe("api");
      expect(billingPhraseServingKind("xai", "chat")).toBe("pay_per_use");
      expect(accountKindServed("xai")).toBe("api");
      expect(isSubscriptionServed("xai")).toBe(false);
      expect(isSubscriptionServedByStore("xai", store)).toBe(false);
      // Explicit per-account query still reads the named account itself.
      expect(billingPhraseOfAccount("xai", "xai:default")).toBe("in_your_plan");
      expect(billingPhraseOfAccount("xai", "xai:api-key")).toBe("pay_per_use");
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips a switched-off sign-in for per-use billing while accountKindServed keeps counting it, and restores it after a timed switch-off ends without rewriting the file", async () => {
    await withStateDirEnv("model-billing-operator-disabled-", async () => {
      vi.useFakeTimers();
      const baseTime = Date.UTC(2026, 11, 22, 7, 0, 0);
      vi.setSystemTime(baseTime);
      const store: AuthProfileStore = {
        ...xai,
        operatorDisabled: {
          "xai:default": { setAt: baseTime - 1_000, until: baseTime + 5_000 },
        },
      };
      saveAuthProfileStore(store);

      // While timed switch-off is active: per-use phrase uses the key, accountKindServed still counts the sign-in.
      expect(accountKindServingKind("xai", "chat")).toBe("api");
      expect(billingPhraseServingKind("xai", "chat")).toBe("pay_per_use");
      expect(accountKindServed("xai")).toBe("subscription");

      // Advance past the timed switch-off without changing the file: cached store re-evaluates against current time.
      vi.setSystemTime(baseTime + 10_000);
      expect(accountKindServingKind("xai", "chat")).toBe("subscription");
      expect(billingPhraseServingKind("xai", "chat")).toBe("in_your_plan");
    });
  });

  it("skips switched-off accounts in providerDrawsPaidExtra and ownerBillingPhraseOfProvider", async () => {
    await withStateDirEnv("model-billing-disabled-paid-extra-owner-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:extra": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: now + HOUR,
            metadata: { paidExtra: "on" },
          },
          "anthropic:plan": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: now + HOUR,
          },
          "my-router:flat": { type: "api_key", provider: "my-router", key: "k1" }, // secret-scan-ok
          "my-router:pay": { type: "api_key", provider: "my-router", key: "k2" }, // secret-scan-ok
        },
        ownerBilling: {
          "my-router:flat": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
          "my-router:pay": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
        },
        operatorDisabled: {
          "anthropic:extra": { setAt: now - 1_000 },
          "my-router:flat": { setAt: now - 1_000 },
        },
      });

      expect(providerDrawsPaidExtra("anthropic", "chat")).toBe(false);
      expect(billingPhraseServingKind("anthropic", "chat")).toBe("in_your_plan");
      expect(ownerBillingPhraseOfProvider("my-router", "chat")).toBe("pay_per_use");
      expect(billingPhraseServingKind("my-router", "chat")).toBe("pay_per_use");
    });
  });

  it("keeps the accountKindServed caption when the only stored sign-in is switched off", async () => {
    await withStateDirEnv("model-billing-only-disabled-signin-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "xai:default": xai.profiles["xai:default"],
        },
        operatorDisabled: {
          "xai:default": { setAt: now - 1_000 },
        },
      });

      expect(accountKindServingKind("xai", "chat")).toBe("subscription");
      expect(billingPhraseServingKind("xai", "chat")).toBe("in_your_plan");
      expect(accountKindServed("xai")).toBe("subscription");
    });
  });

  it("keeps Plan, can cost extra when every account of a provider is switched off", async () => {
    await withStateDirEnv("model-billing-all-disabled-paid-extra-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:plan": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: now + HOUR,
            metadata: { paidExtra: "on" },
          },
        },
        operatorDisabled: {
          "anthropic:plan": { setAt: now - 1_000 },
        },
      });

      expect(billingPhraseServingKind("anthropic", "chat")).toBe("plan_can_cost_extra");
    });
  });

  it("keeps a custom router's Free owner-billing caption when every account is switched off", async () => {
    await withStateDirEnv("model-billing-all-disabled-router-free-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "router-free:default": {
            type: "api_key",
            provider: "router-free",
            key: "k-free", // secret-scan-ok
          },
        },
        ownerBilling: {
          "router-free:default": { default: { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
        },
        operatorDisabled: {
          "router-free:default": { setAt: now - 1_000 },
        },
      });

      expect(ownerBillingPhraseOfProvider("router-free", "chat")).toBe("free");
      expect(billingPhraseServingKind("router-free", "chat")).toBe("free");
    });
  });

  it("keeps a custom router's Pay per use owner-billing caption when every account is switched off", async () => {
    await withStateDirEnv("model-billing-all-disabled-router-pay-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "router-pay:default": {
            type: "api_key",
            provider: "router-pay",
            key: "k-pay", // secret-scan-ok
          },
        },
        ownerBilling: {
          "router-pay:default": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
        },
        operatorDisabled: {
          "router-pay:default": { setAt: now - 1_000 },
        },
      });

      expect(ownerBillingPhraseOfProvider("router-pay", "chat")).toBe("pay_per_use");
      expect(billingPhraseServingKind("router-pay", "chat")).toBe("pay_per_use");
    });
  });

  it("matches accounts stored under old provider spellings through normalizeProviderIdForAuth", async () => {
    await withStateDirEnv("model-billing-old-spelling-", async () => {
      const now = Date.now();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "z-ai:via:cliproxy:a1": {
            type: "api_key",
            provider: "z-ai",
            key: "k-virtual", // secret-scan-ok
            accountKind: "subscription",
            servedKinds: ["chat"],
            servedModels: ["glm-5.3"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "zai-1",
              label: "CLIProxyAPI",
            },
            metadata: { paidExtra: "on" },
          },
          "kimi-coding:default": {
            type: "oauth",
            provider: "kimi-coding",
            access: "a",
            refresh: "r",
            expires: now + HOUR,
            metadata: { paidExtra: "on" },
          },
        },
      });

      expect(billingPhraseServingKind("zai", "chat")).toBe("plan_can_cost_extra");
      expect(billingPhraseServingKind("kimi", "chat")).toBe("plan_can_cost_extra");
    });
  });

  it("skips router copies that do not serve the requested model while keeping no-model calls unchanged", async () => {
    await withStateDirEnv("model-billing-virtual-non-serving-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:key": { type: "api_key", provider: "anthropic", key: "k-direct" }, // secret-scan-ok
          "anthropic:via:cliproxy:a1": {
            type: "api_key",
            provider: "anthropic",
            key: "k-virtual", // secret-scan-ok
            accountKind: "subscription",
            servedKinds: ["chat"],
            servedModels: ["claude-other"],
            metadata: { paidExtra: "on" },
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "claude-1",
              label: "CLIProxyAPI",
            },
          },
          "my-router:key": { type: "api_key", provider: "my-router", key: "k-router-pay" }, // secret-scan-ok
          "my-router:via:cliproxy:a2": {
            type: "api_key",
            provider: "my-router",
            key: "k-router-free", // secret-scan-ok
            accountKind: "api",
            servedKinds: ["chat"],
            servedModels: ["other-model"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a2",
              ref: "router-1",
              label: "CLIProxyAPI",
            },
          },
        },
        ownerBilling: {
          "my-router:key": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
          "my-router:via:cliproxy:a2": { default: { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
        },
      });

      // With model X (not served by the router copy): falls to the direct key.
      expect(accountKindServingKind("anthropic", "chat", "claude-x")).toBe("api");
      expect(providerDrawsPaidExtra("anthropic", "chat", "claude-x")).toBe(false);
      expect(billingPhraseServingKind("anthropic", "chat", "claude-x")).toBe("pay_per_use");
      expect(ownerBillingPhraseOfProvider("my-router", "chat", "model-x")).toBe("pay_per_use");

      // With a model the copy DOES serve, or with no model given: the copy still counts.
      expect(billingPhraseServingKind("anthropic", "chat", "claude-other")).toBe("plan_can_cost_extra");
      expect(billingPhraseServingKind("anthropic", "chat")).toBe("plan_can_cost_extra");
      expect(providerDrawsPaidExtra("anthropic", "chat")).toBe(true);
      expect(ownerBillingPhraseOfProvider("my-router", "chat")).toBe("free");
    });
  });

  it("treats a router copy without servedModels in the raw store file as serving no named model", async () => {
    await withStateDirEnv("model-billing-missing-served-models-", async () => {
      const storePath = resolveAuthStorePathForDisplay();
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          version: 1,
          profiles: {
            "anthropic:key": { type: "api_key", provider: "anthropic", key: "k-direct" }, // secret-scan-ok
            "anthropic:via:cliproxy:a1": {
              type: "api_key",
              provider: "anthropic",
              key: "k-virtual", // secret-scan-ok
              accountKind: "subscription",
              servedKinds: ["chat"],
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "claude-1",
                label: "CLIProxyAPI",
              },
            },
          },
        }),
      );

      expect(accountKindServingKind("anthropic", "chat", "claude-x")).toBe("api");
      expect(billingPhraseServingKind("anthropic", "chat", "claude-x")).toBe("pay_per_use");
    });
  });
});

describe("a key that a vendor and its coding plan share", () => {
  it.each(["volcengine", "volcengine-plan"])("bills by the provider asked about, stored under %s", async (storedAs) => {
    await withStateDirEnv("model-billing-shared-key-", async () => {
      const id = `${storedAs}:default`;
      saveAuthProfileStore({
        version: 1,
        profiles: { [id]: { type: "api_key", provider: storedAs, key: "fixture-key" } }, // secret-scan-ok: inert fixture
      });
      expect(accountKindOfProfile("volcengine", id)).toBe("api");
      expect(billingPhraseOfAccount("volcengine", id)).toBe("pay_per_use");
      expect(accountKindOfProfile("volcengine-plan", id)).toBe("subscription");
      expect(billingPhraseOfAccount("volcengine-plan", id)).toBe("in_your_plan");
    });
  });
});
