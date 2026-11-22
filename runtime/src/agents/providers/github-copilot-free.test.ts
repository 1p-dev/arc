import { describe, expect, it } from "vitest";
import { PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import { harnessPoolList } from "../../gateway/harness-pool/list.js";
import { billingPhraseOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { parseCopilotAccount } from "./github-copilot-api.js";

/**
 * Re-review of lane O, D: paid extra fails closed, so a quota snapshot without `overage_permitted: false` reads as
 * can-cost-extra. A Copilot Free account must still read as a plan and join GitHub Copilot CLI's list by itself. The
 * reply below is the account read GitHub gave for a Copilot Free account on 22 Nov 2026 (`GET
 * api.github.com/copilot_internal/user` with a fine-grained token), with the account's own fields left out.
 */
const FREE_REPLY = {
  access_type_sku: "free_limited_copilot",
  chat_enabled: true,
  copilot_plan: "individual",
  endpoints: { api: "https://api.individual.githubcopilot.com" },
  quota_snapshots: {
    chat: {
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 99.4,
      quota_id: "chat",
      quota_remaining: 198.9,
      unlimited: false,
      has_quota: true,
      token_based_billing: true,
      credits_used: 1,
      remaining: 198,
      entitlement: 200,
    },
    completions: {
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 100,
      quota_id: "completions",
      quota_remaining: 2000,
      unlimited: false,
      has_quota: true,
      token_based_billing: true,
      credits_used: 0,
      remaining: 2000,
      entitlement: 2000,
    },
    premium_interactions: {
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 0,
      quota_id: "premium_interactions",
      quota_remaining: 0,
      unlimited: false,
      has_quota: false,
      token_based_billing: true,
      credits_used: 0,
      remaining: 0,
      entitlement: 0,
    },
  },
};

/** The account as `providers.connect` stores it: the proved answer kept on the credential. */
function connected(paidExtra: boolean | undefined): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "github-copilot:default": {
        type: "api_key",
        provider: "github-copilot",
        keyRef: { source: "vault", provider: "default", id: "fixture" },
        ...(paidExtra === undefined ? {} : { metadata: { [PAID_EXTRA_METADATA_KEY]: paidExtra ? "on" : "off" } }),
      },
    },
  } as AuthProfileStore;
}

function copilotCliList(store: AuthProfileStore) {
  return harnessPoolList({
    harness: "copilot",
    record: undefined,
    store,
    familyHarnessesOf: (provider) => (provider === "github-copilot" ? ["copilot"] : []),
  });
}

describe("a Copilot Free account, as GitHub describes it", () => {
  it("reads as no paid extra: every quota snapshot says overage is not permitted", () => {
    expect(parseCopilotAccount(FREE_REPLY)).toMatchObject({ paidExtra: false, chatEnabled: true });
  });

  it("is in the plan, and joins GitHub Copilot CLI's list by itself", () => {
    const account = parseCopilotAccount(FREE_REPLY);
    const store = connected(account?.paidExtra);
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("in_your_plan");
    expect(copilotCliList(store)).toEqual([
      expect.objectContaining({ profileId: "github-copilot:default", family: true, canBill: false }),
    ]);
  });

  it("would wait for the operator's OK instead, were one snapshot to lose its overage answer", () => {
    const { chat, ...rest } = FREE_REPLY.quota_snapshots;
    const { overage_permitted: _dropped, ...chatWithout } = chat;
    const account = parseCopilotAccount({ ...FREE_REPLY, quota_snapshots: { ...rest, chat: chatWithout } });
    expect(account?.paidExtra).toBe(true);
    const store = connected(account?.paidExtra);
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("plan_can_cost_extra");
    expect(copilotCliList(store)).toEqual([]);
  });
});
