import { describe, expect, it } from "vitest";
import { billingPhraseOfRow, phraseCanBill } from "../canon/billing-phrase.js";
import type { OwnerBillingSetting } from "../canon/owner-billing.js";
import { accountServesOnPlan } from "./account-plan-cost.js";
import { accountKindForCredential, accountPlanZeroesCost } from "./account-plan-predicate.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const SAMPLE_VIA = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a1",
  ref: "auth_1",
  label: "CLIProxyAPI",
};

describe("accountKindForCredential & accountPlanZeroesCost on virtual accounts (via)", () => {
  it("reads canon accountKind whenever credential.via is present", () => {
    const subCred = { type: "api_key", accountKind: "subscription", via: SAMPLE_VIA };
    expect(accountKindForCredential("anthropic", subCred)).toBe("subscription");
    expect(accountPlanZeroesCost("anthropic", subCred)).toBe(true);
    expect(billingPhraseOfRow({ accountKind: accountKindForCredential("anthropic", subCred) })).toBe("in_your_plan");
    expect(phraseCanBill(billingPhraseOfRow({ accountKind: accountKindForCredential("anthropic", subCred) }))).toBe(
      false,
    );

    const apiCred = { type: "api_key", accountKind: "api", via: SAMPLE_VIA };
    expect(accountKindForCredential("anthropic", apiCred)).toBe("api");
    expect(accountPlanZeroesCost("anthropic", apiCred)).toBe(false);
    expect(billingPhraseOfRow({ accountKind: accountKindForCredential("anthropic", apiCred) })).toBe("pay_per_use");
    expect(phraseCanBill(billingPhraseOfRow({ accountKind: accountKindForCredential("anthropic", apiCred) }))).toBe(
      true,
    );

    const includedCred = { type: "api_key", accountKind: "included", via: SAMPLE_VIA };
    expect(accountKindForCredential("google-antigravity", includedCred)).toBe("included");
    expect(accountPlanZeroesCost("google-antigravity", includedCred)).toBe(true);
    expect(billingPhraseOfRow({ accountKind: accountKindForCredential("google-antigravity", includedCred) })).toBe(
      "included",
    );
  });

  it("fails closed to 'api' when credential.via has missing or invalid accountKind (including 'api_key')", () => {
    for (const badKind of [undefined, null, "", "api_key", "plan", "free", 42]) {
      const cred = { type: "api_key", accountKind: badKind, via: SAMPLE_VIA };
      expect(accountKindForCredential("anthropic", cred)).toBe("api");
      expect(accountKindForCredential("openai-codex", cred)).toBe("api");
      expect(accountPlanZeroesCost("anthropic", cred)).toBe(false);
      expect(accountPlanZeroesCost("openai-codex", cred)).toBe(false);
    }
  });

  it("honors explicit ownerBilling overrides on virtual accounts", () => {
    const apiVia = { type: "api_key", accountKind: "api", via: SAMPLE_VIA };
    const flatRate: OwnerBillingSetting = {
      default: { mode: "flat_rate", by: "operator", at: "2026-12-04T00:00:00Z" },
    };
    expect(accountKindForCredential("cliproxy", apiVia, flatRate)).toBe("subscription");
    expect(accountPlanZeroesCost("cliproxy", apiVia, flatRate)).toBe(true);

    const subVia = { type: "api_key", accountKind: "subscription", via: SAMPLE_VIA };
    const payPerUse: OwnerBillingSetting = {
      default: { mode: "pay_per_use", by: "operator", at: "2026-12-04T00:00:00Z" },
    };
    expect(accountKindForCredential("cliproxy", subVia, payPerUse)).toBe("api");
    expect(accountPlanZeroesCost("cliproxy", subVia, payPerUse)).toBe(false);
  });

  it("evaluates accountServesOnPlan truthfully for :via: profiles even on providers without planDependsOnAccount", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:via:cliproxy:a8": {
          type: "api_key",
          provider: "google-antigravity",
          key: "test-key", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: ["gemini-4-neon"],
          servedKinds: ["chat"],
          via: { ...SAMPLE_VIA, prefix: "a8", ref: "auth_8" },
        },
        "openai-codex:via:cliproxy:a9": {
          type: "api_key",
          provider: "openai-codex",
          key: "test-key", // secret-scan-ok: inert fixture
          accountKind: "api",
          servedModels: ["gpt-6-sol"],
          servedKinds: ["chat"],
          via: { ...SAMPLE_VIA, prefix: "a9", ref: "auth_9" },
        },
      },
    };

    expect(
      accountServesOnPlan("google-antigravity", { profileId: "google-antigravity:via:cliproxy:a8" }, { store }),
    ).toBe(true);
    // Even though openai-codex catalogue has plan: "always", a :via: profile with accountKind: "api" fails closed.
    expect(accountServesOnPlan("openai-codex", { profileId: "openai-codex:via:cliproxy:a9" }, { store })).toBe(false);
    // A missing/deleted :via: profile on a plan: "always" provider also fails closed rather than zeroing cost.
    expect(accountServesOnPlan("openai-codex", { profileId: "openai-codex:via:cliproxy:missing" }, { store })).toBe(
      false,
    );
  });
});
