import { describe, expect, it } from "vitest";
import { buildAccountFacts, buildCredentialFacts } from "@/components/provider-detail/account-facts";
import type { ProviderAccount } from "@/gateway/providerAccounts";

const account = (over: Partial<ProviderAccount>): ProviderAccount => ({
  provider: "openai-codex",
  profileSource: "oauth",
  fetchedAt: 0,
  ...over,
});

const idFacts = (a: ProviderAccount) =>
  buildAccountFacts(a).groups.flatMap((g) => g.facts.filter((f) => /^account id$/i.test(f.label)).map(() => g.title));

describe("account facts", () => {
  it.each([
    ["openai-codex", "ChatGPT"],
    ["anthropic", "Claude"],
    ["xai", "another provider"],
  ])("shows the account id once, under Identifiers (%s: %s)", (provider) => {
    const a = account({ provider, accountId: "acct_1", details: { accountId: "acct_1", other: "x" } });
    expect(idFacts(a)).toEqual(["Identifiers"]);
  });

  it("takes the id from the details when the account has none of its own", () => {
    expect(idFacts(account({ details: { accountId: "acct_2" } }))).toEqual(["Identifiers"]);
  });

  it("matches virtual accounts by their real upstream provider and omits stripped fields with no placeholders", () => {
    const via = {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a6",
      ref: "a6",
      label: "CLIProxyAPI",
    };
    const codexFacts = buildAccountFacts(
      account({
        provider: "openai-codex",
        email: ["owner", "example.com"].join("@"),
        plan: "plus",
        planLabel: "ChatGPT Plus",
        accountId: "5eed0006-7e57-4a66-8b0b-c0ffee000006",
        details: { planType: "plus" },
        via,
      }),
    );
    expect(codexFacts.groups).toEqual([
      {
        title: "Account",
        description: "Who this sign-in belongs to.",
        facts: [
          { label: "Email", value: ["owner", "example.com"].join("@") },
          { label: "Plan", value: "ChatGPT Plus", mono: false },
          { label: "Plan type", value: "Plus", mono: false },
          { label: "Sign-in", value: "OAuth", mono: false },
        ],
      },
      {
        title: "Identifiers",
        description: "The provider's own ids for this account.",
        facts: [{ label: "Account ID", value: "5eed0006-7e57-4a66-8b0b-c0ffee000006", mono: true }],
      },
    ]);

    const claudeFacts = buildAccountFacts(
      account({
        provider: "anthropic",
        email: ["claude", "example.com"].join("@"),
        name: "Sam Example",
        planLabel: "Claude Max 20x",
        orgName: "Example Org",
        rateTier: "default_claude_max_20x",
        accountId: "11111111-2222-3333-4444-555555555555",
        details: {
          subscriptionStatus: "active",
          createdAt: "2025-03-01T00:00:00Z",
          organizationType: "claude_max",
          organizationUuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          billingType: "stripe_subscription",
          hasExtraUsageEnabled: true,
          application: "Claude Code",
        },
        via: { ...via, prefix: "a1", ref: "a1" },
      }),
    );
    expect(claudeFacts.groups.map((g) => g.title)).toEqual(["Account", "Organisation", "Identifiers"]);
    expect(claudeFacts.groups.find((g) => g.title === "Organisation")?.facts).toContainEqual({
      label: "Organisation ID",
      value: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      mono: true,
    });
    expect(claudeFacts.billing).toEqual([
      { label: "Rate tier", value: "default_claude_max_20x", mono: true },
      { label: "Extra usage", value: "Yes" },
      { label: "Billing type", value: "Stripe Subscription", mono: false },
      { label: "Application", value: "Claude Code", mono: false },
    ]);

    const agFacts = buildAccountFacts(
      account({
        provider: "google-antigravity",
        email: ["ag", "example.com"].join("@"),
        planLabel: "Google AI Ultra",
        via: { ...via, prefix: "a2", ref: "a2" },
      }),
    );
    expect(agFacts.groups).toEqual([
      {
        title: "Account",
        description: "Who this sign-in belongs to.",
        facts: [
          { label: "Email", value: ["ag", "example.com"].join("@"), mono: false },
          { label: "Plan", value: "Google AI Ultra", mono: false },
          { label: "Sign-in", value: "OAuth", mono: false },
        ],
      },
    ]);
  });

  it("puts the account's credit balance on a row of its own, under Plan", () => {
    const rows = (credits?: string) =>
      buildAccountFacts(account({ planLabel: "ChatGPT Pro ($4.20)" }), credits)
        .groups.find((g) => g.title === "Account")
        ?.facts.map((f) => [f.label, f.value]);
    expect(rows("$4.20")).toEqual([["Plan", "ChatGPT Pro"], ["Credits", "$4.20"], ["Sign-in", "OAuth"]]);
    expect(rows()).toEqual([["Plan", "ChatGPT Pro"], ["Sign-in", "OAuth"]]);
  });

  it("names the plan without the credit balance a stored label carries", () => {
    const plan = (over: Partial<ProviderAccount>) =>
      buildAccountFacts(account(over)).groups.flatMap((g) => g.facts).find((f) => f.label === "Plan")?.value;
    expect(plan({ planLabel: "ChatGPT Pro ($4.20)" })).toBe("ChatGPT Pro");
    expect(plan({ planLabel: "pro ($4.20)" })).toBe("ChatGPT Pro");
    expect(plan({ planLabel: "$4.20" })).toBeUndefined();
    expect(plan({ provider: "anthropic", planLabel: "max_5x" })).toBe("Claude Max 5x");
    expect(plan({ provider: "xai", planLabel: "SuperGrok" })).toBe("SuperGrok");
  });

  it("uses Arc rather than Player One in credential connection copy", () => {
    const groups = buildCredentialFacts({ authType: "No key" });
    expect(groups[0]?.description).toBe("How Arc connects to it.");
  });

  it("hides internal viaRef hash from the Other facts table without mutating stored details", () => {
    const details = { viaRef: "a1b2c3d4e5f60718", tierNote: "Early access" };
    const facts = buildAccountFacts(
      account({
        provider: "google-antigravity",
        email: ["ag", "example.com"].join("@"),
        details,
      }),
    );
    const otherGroup = facts.groups.find((g) => g.title === "Other");
    expect(otherGroup?.facts).toEqual([{ label: "Tier Note", value: "Early access", mono: false }]);
    expect(JSON.stringify(facts)).not.toContain("a1b2c3d4e5f60718");
    expect(JSON.stringify(facts)).not.toContain("Via Ref");
    // Stored details.viaRef remains untouched.
    expect(details.viaRef).toBe("a1b2c3d4e5f60718");

    // When viaRef is the only detail key, no empty Other group is emitted.
    const onlyViaRef = buildAccountFacts(
      account({
        provider: "google-antigravity",
        details: { viaRef: "a1b2c3d4e5f60718" },
      }),
    );
    expect(onlyViaRef.groups.find((g) => g.title === "Other")).toBeUndefined();
  });
});
