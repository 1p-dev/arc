import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { billingPhraseOfRow, credentialDrawsPaidExtra, phraseCanBill } from "../../canon/billing-phrase.js";
import { OWNER_BILLING_BY_OPERATOR } from "../../canon/owner-billing.js";
import { parseClaudeUsagePayload, parseCodexUsagePayload } from "../../infra/provider-usage.parsers.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { syncProfilePaidExtraFromUsageSnapshot } from "./paid-extra.js";
import {
  billingPhraseOfStoredProfile,
  newAccountPlacements,
  readAccountPlace,
  storedProfileCanBill,
} from "./routability.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// A GitHub Copilot account is a plan (its catalogue file says every account is), and the provider tells, as the
// token is proved, whether usage past the plan's allowance bills: that answer, kept on the credential, decides
// whether its uses are in the plan or can cost extra (lane O, 22 Nov 2026).
function copilotStore(paidExtra?: "on" | "off"): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "github-copilot:default": {
        type: "api_key",
        provider: "github-copilot",
        keyRef: { source: "vault", provider: "default", id: "fixture" },
        ...(paidExtra ? { metadata: { paidExtra } } : {}),
      },
    },
  } as AuthProfileStore;
}

describe("a plan account's paid extra usage", () => {
  it("is in the plan, and cannot bill, only while its provider says nothing past the plan bills", () => {
    const store = copilotStore("off");
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("in_your_plan");
    expect(storedProfileCanBill(store, "github-copilot:default")).toBe(false);
  });

  // Security review of lane O, finding 2: an account with no answer (a device-login token, a reply with no quota
  // snapshots) fails closed.
  it("can cost extra when no answer is stored, or the stored one is not one Arc writes", () => {
    for (const store of [copilotStore(), copilotStore("maybe" as "on")]) {
      expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("plan_can_cost_extra");
      expect(storedProfileCanBill(store, "github-copilot:default")).toBe(true);
    }
  });

  it("can cost extra, and so waits for the operator's OK, when its provider says usage past the plan bills", () => {
    const store = copilotStore("on");
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("plan_can_cost_extra");
    expect(storedProfileCanBill(store, "github-copilot:default")).toBe(true);
    const placements = newAccountPlacements({ store, profileId: "github-copilot:default", holdBillingUses: true });
    expect(placements.length).toBeGreaterThan(0);
    expect(placements.every((placement) => placement.phrase === "plan_can_cost_extra" && placement.held)).toBe(true);
  });
});

const NOW = Date.parse("2026-12-04T06:00:00Z");

function stubCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

beforeEach(() => {
  registerVirtualAccountAdapter(stubCliProxyAdapter());
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
});

function makeDirectClaudeStore(metadata?: Record<string, string>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-access", // secret-scan-ok: inert unit fixture
        refresh: "tok-refresh", // secret-scan-ok: inert unit fixture
        expires: NOW + 3_600_000,
        ...(metadata ? { metadata } : {}),
      },
    },
  };
}

function makeVirtualCodexStore(metadata?: Record<string, string>): AuthProfileStore {
  const virtual: VirtualAccountCredential = {
    type: "api_key",
    provider: "openai-codex",
    key: "router-client-key", // secret-scan-ok: inert unit fixture
    accountKind: "subscription",
    servedModels: ["gpt-5.4"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a6",
      ref: "idx-codex-6",
      label: "CLIProxyAPI",
    },
    ...(metadata ? { metadata } : {}),
  };
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: "router-client-key", // secret-scan-ok: inert unit fixture
      },
      "openai-codex:via:cliproxy:a6": virtual,
    },
  };
}

describe("D-1204: paid extra usage on subscription sign-ins ('Plan, can cost extra')", () => {
  it("accepts both string 'on'/'off' and boolean true/false in credentialDrawsPaidExtra", () => {
    expect(credentialDrawsPaidExtra({ metadata: { paidExtra: "on" } })).toBe(true);
    expect(credentialDrawsPaidExtra({ metadata: { paidExtra: true as unknown as string } })).toBe(true);
    expect(credentialDrawsPaidExtra({ metadata: { paidExtra: "off" } })).toBe(false);
    expect(credentialDrawsPaidExtra({ metadata: { paidExtra: false as unknown as string } })).toBe(false);
    expect(credentialDrawsPaidExtra({ metadata: {} })).toBe(false);
    expect(credentialDrawsPaidExtra(undefined)).toBe(false);
  });

  it("returns plan_can_cost_extra (canBill: true) even when ownerBilling is flat_rate", () => {
    const phrase = billingPhraseOfRow({
      accountKind: "subscription",
      chargedApart: true,
      ownerBilling: "flat_rate",
    });
    expect(phrase).toBe("plan_can_cost_extra");
    expect(phraseCanBill(phrase)).toBe(true);

    expect(
      billingPhraseOfRow({
        accountKind: "subscription",
        chargedApart: false,
        ownerBilling: "flat_rate",
      }),
    ).toBe("in_your_plan");
  });

  it("parses Codex paid credits into extraUsage and leaves unreported payloads undefined", () => {
    expect(
      parseCodexUsagePayload(
        {
          plan_type: "plus",
          credits: { has_credits: true, balance: "12.50" },
        },
        NOW,
      ).extraUsage,
    ).toEqual({ enabled: true, canServe: true, spendLimitReached: false, currency: "USD", decimalPlaces: 2 });

    expect(
      parseCodexUsagePayload(
        {
          plan_type: "pro",
          credits: { has_credits: true, unlimited: true },
        },
        NOW,
      ).extraUsage,
    ).toEqual({ enabled: true, canServe: true, spendLimitReached: false });

    expect(
      parseCodexUsagePayload(
        {
          plan_type: "plus",
          credits: { has_credits: true, balance: "0" },
        },
        NOW,
      ).extraUsage,
    ).toEqual({ enabled: true, canServe: false, spendLimitReached: true, currency: "USD", decimalPlaces: 2 });

    expect(
      parseCodexUsagePayload(
        {
          plan_type: "plus",
          credits: { has_credits: false, balance: "0" },
        },
        NOW,
      ).extraUsage,
    ).toEqual({ enabled: false, canServe: false, spendLimitReached: false, currency: "USD", decimalPlaces: 2 });

    // Unreported credits must stay undefined so Arc never invents a false block.
    expect(
      parseCodexUsagePayload(
        {
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 25, reset_after_seconds: 3600 } },
        },
        NOW,
      ).extraUsage,
    ).toBeUndefined();
  });

  it("persists metadata.paidExtra on direct and via subscription profiles from authoritative snapshots only", async () => {
    const directStore = makeDirectClaudeStore();
    const applyTo = (target: AuthProfileStore) => async (opts: { updater: (s: AuthProfileStore) => boolean }) =>
      opts.updater(target) ? target : null;

    const freshOn: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:default",
      windows: [{ label: "5h", usedPercent: 30 }],
      extraUsage: { enabled: true, canServe: true },
    };
    expect(
      await syncProfilePaidExtraFromUsageSnapshot(
        { snapshot: freshOn, store: directStore },
        { update: applyTo(directStore) as never },
      ),
    ).toBe(true);
    expect(directStore.profiles["anthropic:default"]?.metadata?.paidExtra).toBe("on");

    // Stale or errored snapshots must NOT overwrite metadata.
    const staleOff: ProviderUsageSnapshot = {
      ...freshOn,
      stale: true,
      extraUsage: { enabled: false, canServe: false },
    };
    expect(
      await syncProfilePaidExtraFromUsageSnapshot(
        { snapshot: staleOff, store: directStore },
        { update: applyTo(directStore) as never },
      ),
    ).toBe(false);
    expect(directStore.profiles["anthropic:default"]?.metadata?.paidExtra).toBe("on");

    // Unreported extraUsage must leave existing state untouched.
    const unreported: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:default",
      windows: [{ label: "5h", usedPercent: 30 }],
    };
    expect(
      await syncProfilePaidExtraFromUsageSnapshot(
        { snapshot: unreported, store: directStore },
        { update: applyTo(directStore) as never },
      ),
    ).toBe(false);
    expect(directStore.profiles["anthropic:default"]?.metadata?.paidExtra).toBe("on");

    // Authoritative disabled resets cleanly to "off".
    const freshOff: ProviderUsageSnapshot = {
      ...freshOn,
      extraUsage: { enabled: false, canServe: false },
    };
    expect(
      await syncProfilePaidExtraFromUsageSnapshot(
        { snapshot: freshOff, store: directStore },
        { update: applyTo(directStore) as never },
      ),
    ).toBe(true);
    expect(directStore.profiles["anthropic:default"]?.metadata?.paidExtra).toBe("off");

    // Same persistence works identically for virtual `via` Codex sign-ins.
    const virtualStore = makeVirtualCodexStore();
    const viaOn: ProviderUsageSnapshot = {
      provider: "openai-codex",
      displayName: "ChatGPT",
      profileId: "openai-codex:via:cliproxy:a6",
      windows: [{ label: "5h", usedPercent: 10 }],
      extraUsage: { enabled: true, canServe: true },
    };
    expect(
      await syncProfilePaidExtraFromUsageSnapshot(
        { snapshot: viaOn, store: virtualStore },
        { update: applyTo(virtualStore) as never },
      ),
    ).toBe(true);
    expect(virtualStore.profiles["openai-codex:via:cliproxy:a6"]?.metadata?.paidExtra).toBe("on");
  });

  it("holds a paid-extra sign-in behind one clear Allow (even over flat_rate) and releases after Allow or when disabled", () => {
    const store = makeVirtualCodexStore({ paidExtra: "on" });
    store.accountYesSince = 1;
    // Even if operator previously set flat_rate or had an earlier in_your_plan yes, paidExtra wins.
    store.ownerBilling = {
      "openai-codex:via:cliproxy:a6": {
        default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: "2026-12-01T00:00:00Z" },
      },
    };
    store.accountYes = {
      "openai-codex:via:cliproxy:a6": {
        chat: {
          at: NOW - 10_000,
          phrase: "in_your_plan",
          by: "operator",
          via: "page",
        },
      },
    };

    expect(billingPhraseOfStoredProfile(store, "openai-codex:via:cliproxy:a6")).toBe("plan_can_cost_extra");
    expect(readAccountPlace(store, "openai-codex:via:cliproxy:a6", "chat")).toBe("not_routable");

    const heldAuto = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(heldAuto.automatic).toBe(false);
    expect(heldAuto.canBill).toBe(true);
    expect(heldAuto.billingPhrase).toBe("plan_can_cost_extra");
    expect(heldAuto.reason).toBe("billing_hold");
    expect(heldAuto.explanation).toContain("can cost extra");

    const heldOperator = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "operator",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(heldOperator.pickable).toBe(true);
    expect(heldOperator.reason).toBe("billing_hold");

    // Once the operator grants one clear Allow for plan_can_cost_extra, automatic routing resumes.
    store.accountYes = {
      ...store.accountYes,
      "openai-codex:via:cliproxy:a6": {
        chat: {
          at: NOW,
          phrase: "plan_can_cost_extra",
          by: "operator",
          via: "page",
        },
      },
    };
    const allowed = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(allowed.automatic).toBe(true);
    expect(allowed.canBill).toBe(true);
    expect(allowed.billingPhrase).toBe("plan_can_cost_extra");
    expect(allowed.reason).toBe("ready");

    // When paid extra is later turned off, billing phrase cleanly reverts to in_your_plan (canBill: false).
    store.profiles["openai-codex:via:cliproxy:a6"].metadata = { paidExtra: "off" };
    const reverted = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(reverted.automatic).toBe(true);
    expect(reverted.canBill).toBe(false);
    expect(reverted.billingPhrase).toBe("in_your_plan");
    expect(reverted.reason).toBe("ready");
  });

  it("holds an unplaced virtual subscription (chat and gained non-chat kind) with an explicit pay_per_use override behind consent", () => {
    const store = makeVirtualCodexStore();
    store.profiles["openai-codex:via:cliproxy:a6"] = {
      ...(store.profiles["openai-codex:via:cliproxy:a6"] as VirtualAccountCredential),
      servedKinds: ["chat", "image-description"],
    };
    store.accountYesSince = NOW - 60_000;
    // Unplaced for chat (no accountPlace), and gained non-chat kind (accountKindPlaces exists with no image-description entry).
    store.accountKindPlaces = {
      "openai-codex:via:cliproxy:a6": { places: {} },
    };
    store.ownerBilling = {
      "openai-codex:via:cliproxy:a6": {
        default: { mode: "pay_per_use", by: OWNER_BILLING_BY_OPERATOR, at: "2026-12-01T00:00:00Z" },
      },
    };

    expect(readAccountPlace(store, "openai-codex:via:cliproxy:a6", "chat")).toBe("not_routable");
    expect(readAccountPlace(store, "openai-codex:via:cliproxy:a6", "image-description")).toBe("not_routable");

    const chatAvail = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(chatAvail.automatic).toBe(false);
    expect(chatAvail.canBill).toBe(true);
    expect(chatAvail.reason).toBe("billing_hold");

    const visionAvail = evaluateAvailability(
      {
        kind: "image-description",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(visionAvail.automatic).toBe(false);
    expect(visionAvail.canBill).toBe(true);
    expect(visionAvail.reason).toBe("billing_hold");
  });

  it("lets authoritative paidExtra beat explicit Free on a placed virtual sign-in while keeping explicit Free on API keys", () => {
    expect(
      billingPhraseOfRow({
        accountKind: "subscription",
        chargedApart: true,
        ownerBilling: "free",
      }),
    ).toBe("plan_can_cost_extra");
    expect(
      billingPhraseOfRow({
        accountKind: "api",
        chargedApart: false,
        ownerBilling: "free",
      }),
    ).toBe("free");

    const store = makeVirtualCodexStore({ paidExtra: "on" });
    store.accountYesSince = NOW - 60_000;
    store.accountPlace = { "openai-codex:via:cliproxy:a6": "routable" };
    store.ownerBilling = {
      "openai-codex:via:cliproxy:a6": {
        default: { mode: "free", by: OWNER_BILLING_BY_OPERATOR, at: "2026-12-01T00:00:00Z" },
      },
    };

    expect(billingPhraseOfStoredProfile(store, "openai-codex:via:cliproxy:a6")).toBe("plan_can_cost_extra");
    expect(readAccountPlace(store, "openai-codex:via:cliproxy:a6", "chat")).toBe("not_routable");
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "openai-codex", model: "gpt-5.4" },
        profileId: "openai-codex:via:cliproxy:a6",
        caller: "automatic",
        now: NOW,
      },
      { store, providers: [] },
    );
    expect(verdict.automatic).toBe(false);
    expect(verdict.canBill).toBe(true);
    expect(verdict.billingPhrase).toBe("plan_can_cost_extra");
    expect(verdict.reason).toBe("billing_hold");
  });

  it("keeps Claude extra_usage unreported when is_enabled is absent or non-boolean and blocks mismatched expectedIdentity writes", async () => {
    expect(
      parseClaudeUsagePayload({
        five_hour: { utilization: 20 },
        extra_usage: { monthly_limit: 5000, used_credits: 100 },
      }).extraUsage,
    ).toBeUndefined();
    expect(
      parseClaudeUsagePayload({
        five_hour: { utilization: 20 },
        extra_usage: { is_enabled: "yes" as unknown as boolean },
      }).extraUsage,
    ).toBeUndefined();

    const store = makeVirtualCodexStore({ paidExtra: "on" });
    const applyTo = (target: AuthProfileStore) => async (opts: { updater: (s: AuthProfileStore) => boolean }) =>
      opts.updater(target) ? target : null;

    // Mismatched via.ref (profile slot re-bound to another router account) must not overwrite metadata.paidExtra.
    const mismatched = await syncProfilePaidExtraFromUsageSnapshot(
      {
        snapshot: {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:via:cliproxy:a6",
          windows: [{ label: "5h", usedPercent: 10 }],
          extraUsage: { enabled: false, canServe: false },
        },
        store,
        expectedIdentity: { provider: "openai-codex", isVirtual: true, viaRef: "stale-other-ref" },
      },
      { update: applyTo(store) as never },
    );
    expect(mismatched).toBe(false);
    expect(store.profiles["openai-codex:via:cliproxy:a6"]?.metadata?.paidExtra).toBe("on");
  });
});
