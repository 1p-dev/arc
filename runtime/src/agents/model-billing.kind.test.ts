import { describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  accountKindServed,
  accountKindServingKind,
  billingPhraseOfAccount,
  billingPhraseServingKind,
  isSubscriptionServed,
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
});
