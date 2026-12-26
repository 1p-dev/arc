import { describe, expect, it } from "vitest";
import { PROVIDER_LABELS, usageProviders } from "../infra/provider-usage.shared.js";
import {
  accountNamingKind,
  accountLabelFromProfileId,
  describeProviderAccount,
  formatToolAccountName,
  parseVirtualAccountProfileId,
  PROVIDER_CONSUMER_LABELS,
  providerAccountSubject,
  providerConsumerLabel,
  providerFromProfileId,
} from "./provider-account-subject.js";

describe("provider consumer labels", () => {
  it("names the providers whose consumer name is not their id", () => {
    expect(providerConsumerLabel("xai")).toBe("xAI");
    expect(providerConsumerLabel("openai-codex")).toBe("ChatGPT subscription");
    expect(providerConsumerLabel("anthropic")).toBe("Claude");
    expect(providerConsumerLabel("moonshot")).toBe("Kimi API");
  });

  it("folds the id aliases the platform already folds", () => {
    // normalizeProviderId owns the aliases; the table carries no alias rows.
    expect(providerConsumerLabel("kimi-code")).toBe("Kimi Code");
    expect(providerConsumerLabel("kimi-coding")).toBe("Kimi Code");
    expect(providerConsumerLabel("z.ai")).toBe("z.ai");
    expect(providerConsumerLabel(" XAI ")).toBe("xAI");
  });

  it("returns an unknown id as the operator spelled it, never title-cased", () => {
    // Discovery notices pass a providers-store ROW id the operator chose.
    // "Moonshot Kimi Api" reads as a different product than the row they named.
    expect(providerConsumerLabel("moonshot-kimi-api")).toBe("moonshot-kimi-api");
    expect(providerConsumerLabel(undefined)).toBe("Provider");
    expect(providerConsumerLabel("   ")).toBe("Provider");
  });

  it("is the one owner of the usage panels' labels", () => {
    // PROVIDER_LABELS is a derived view; a value that drifts from this table
    // would let the Usage page and a notice call one provider two things.
    for (const provider of usageProviders) {
      expect(PROVIDER_LABELS[provider]).toBe(PROVIDER_CONSUMER_LABELS[provider]);
    }
    expect(PROVIDER_LABELS["openai-codex"]).toBe("ChatGPT subscription");
  });
});

describe("profile id halves", () => {
  it("splits a profile id into its provider and its account", () => {
    expect(providerFromProfileId("xai:default")).toBe("xai");
    expect(accountLabelFromProfileId("xai:default")).toBe("default");
    expect(accountLabelFromProfileId("anthropic:work:eu")).toBe("work:eu");
  });

  it("treats a colonless or empty id as a whole, not as a half", () => {
    expect(providerFromProfileId("default")).toBe("default");
    expect(accountLabelFromProfileId("default")).toBe("default");
    expect(accountLabelFromProfileId("xai:")).toBeUndefined();
    expect(accountLabelFromProfileId(undefined)).toBeUndefined();
  });
});

describe("describeProviderAccount", () => {
  it("names the provider and the account the operator authored", () => {
    expect(
      describeProviderAccount({ provider: "anthropic", profileId: "anthropic:acct-1", accountName: "FRANK" }),
    ).toEqual({ provider: "Claude", account: "FRANK", subject: "Claude (FRANK)" });
  });

  it("never exposes sign-in emails, falling back to plain kind or provider instead", () => {
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        email: "user@example.com",
        accountKind: "subscription",
      }),
    ).toEqual({ provider: "xAI", subject: "xAI (sign-in)" });
    expect(
      describeProviderAccount({ provider: "xai", profileId: "xai:default", email: "user@example.com" }).subject,
    ).toBe("xAI");
    // An email accidentally passed via accountName is suppressed too.
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        accountName: "user@example.com",
        accountKind: "api",
      }).subject,
    ).toBe("xAI (API key)");
    // The operator's own name still wins over the kind fallback.
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        accountName: "Grok work",
        email: "user@example.com",
        accountKind: "subscription",
      }).subject,
    ).toBe("xAI (Grok work)");
    // A short operator label like "me@" (not an email address) is kept.
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        accountName: "me@",
        accountKind: "subscription",
      }).subject,
    ).toBe("xAI (me@)");
  });

  it("never falls back to raw profile ids (UUIDs, :default, or email-shaped ids), using plain kind instead", () => {
    const uuidId = "anthropic:5eed0002-7e57-4a22-8b0b-c0ffee000002";
    expect(describeProviderAccount({ provider: "anthropic", profileId: uuidId, accountKind: "subscription" })).toEqual({
      provider: "Claude",
      subject: "Claude (sign-in)",
    });
    expect(describeProviderAccount({ provider: "anthropic", profileId: uuidId, accountKind: "api" }).subject).toBe(
      "Claude (API key)",
    );
    expect(describeProviderAccount({ provider: "anthropic", profileId: uuidId }).subject).toBe("Claude");
    expect(describeProviderAccount({ provider: "xai", profileId: "xai:default" }).subject).toBe("xAI");
    expect(
      describeProviderAccount({ provider: "anthropic", profileId: "anthropic:user@example.com", accountKind: "oauth" })
        .subject,
    ).toBe("Claude (sign-in)");
  });

  it("names a key that is on a plan as a key, and a router's account by the kind the router gives it", () => {
    expect(accountNamingKind("subscription", { type: "api_key" })).toBe("api_key");
    expect(accountNamingKind("subscription", { type: "oauth" })).toBe("subscription");
    // A sign-in held on a paired computer stays a sign-in, with or without a kind.
    expect(accountNamingKind("subscription", { type: "machine" })).toBe("subscription");
    expect(accountNamingKind(undefined, { type: "machine" })).toBe("machine");
    expect(accountNamingKind("subscription", { type: "api_key", via: { adapter: "cliproxy" } })).toBe("subscription");
    expect(accountNamingKind("included", { type: "api_key" })).toBe("included");
    expect(accountNamingKind(undefined, { type: "token" })).toBe("token");
    expect(accountNamingKind(undefined, undefined)).toBeUndefined();
    const accountKind = accountNamingKind("subscription", { type: "api_key" });
    expect(describeProviderAccount({ provider: "cliproxy", profileId: "cliproxy:default", accountKind }).subject).toBe(
      "CLIProxyAPI (API key)",
    );
  });

  it("never renders the account alone, and never stutters the provider", () => {
    const described = describeProviderAccount({ provider: "xai", profileId: "xai:xai" });
    expect(described.subject).toBe("xAI");
    expect(described.account).toBeUndefined();
    expect(describeProviderAccount({ provider: "anthropic" }).subject).toBe("Claude");
  });

  it("recovers the provider from the profile id when the credential has none", () => {
    expect(describeProviderAccount({ profileId: "openai-codex:work" }).subject).toBe("ChatGPT subscription");
    expect(describeProviderAccount({ profileId: "openai-codex:work", accountKind: "subscription" }).subject).toBe(
      "ChatGPT subscription (sign-in)",
    );
    expect(describeProviderAccount({}).subject).toBe("Provider");
    expect(describeProviderAccount({ provider: "", profileId: "" }).subject).toBe("Provider");
  });

  it("exposes the subject alone for callers that only interpolate it", () => {
    expect(providerAccountSubject({ provider: "xai", profileId: "xai:default", accountKind: "subscription" })).toBe(
      "xAI (sign-in)",
    );
    expect(providerAccountSubject({ provider: "xai", profileId: "xai:default" })).toBe("xAI");
  });
});

describe(":via: virtual-account profile display formatting", () => {
  it("parses <upstreamProvider>:via:<adapter>:<prefix> and never leaks raw via:<adapter>:<prefix>", () => {
    expect(parseVirtualAccountProfileId("anthropic:via:cliproxy:a1")).toEqual({
      provider: "anthropic",
      adapter: "cliproxy",
      prefix: "a1",
    });
    expect(parseVirtualAccountProfileId("google-antigravity:via:cliproxy:a8")).toEqual({
      provider: "google-antigravity",
      adapter: "cliproxy",
      prefix: "a8",
    });
    expect(parseVirtualAccountProfileId("anthropic:work:eu")).toBeUndefined();
    expect(parseVirtualAccountProfileId("xai:default")).toBeUndefined();

    expect(accountLabelFromProfileId("anthropic:via:cliproxy:a1")).toBe("a1");
    expect(accountLabelFromProfileId("google-antigravity:via:cliproxy:a8")).toBe("a8");
  });

  it("formats :via: accounts with human display name or plain kind + via <label>, never raw prefix", () => {
    expect(
      describeProviderAccount({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        accountName: "Claude 1",
        viaLabel: "CLIProxyAPI",
      }),
    ).toEqual({
      provider: "Claude",
      account: "Claude 1",
      viaLabel: "CLIProxyAPI",
      subject: "Claude 1 · via CLIProxyAPI",
    });

    expect(
      describeProviderAccount({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        accountKind: "subscription",
      }).subject,
    ).toBe("Claude (sign-in) · via CLIProxyAPI");

    expect(
      describeProviderAccount({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
      }).subject,
    ).toBe("Claude · via CLIProxyAPI");

    expect(
      describeProviderAccount({
        profileId: "google-antigravity:via:cliproxy:a8",
      }).subject,
    ).toBe("Google Antigravity · via CLIProxyAPI");

    expect(
      describeProviderAccount({
        provider: "google-antigravity",
        profileId: "google-antigravity:via:cliproxy:a8",
        accountName: "Google Antigravity 2",
        viaLabel: "CLIProxyAPI",
      }).subject,
    ).toBe("Google Antigravity 2 · via CLIProxyAPI");

    expect(
      describeProviderAccount({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        accountName: "Team",
        viaLabel: "CLIProxyAPI",
      }).subject,
    ).toBe("Claude (Team) · via CLIProxyAPI");
  });

  it("formats provider tool card labels without raw profile ids or emails", () => {
    expect(
      formatToolAccountName({
        profileId: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        providerDisplayName: "Anthropic",
        accountName: "Claude 1",
        viaLabel: "CLIProxyAPI",
      }),
    ).toBe("Claude 1 · via CLIProxyAPI");

    expect(
      formatToolAccountName({
        profileId: "google-antigravity:via:cliproxy:a8",
        provider: "google-antigravity",
        providerDisplayName: "Google Antigravity",
      }),
    ).toBe("Google Antigravity · via CLIProxyAPI");

    expect(
      formatToolAccountName({
        profileId: "cliproxy:default",
        provider: "cliproxy",
        providerDisplayName: "CLIProxyAPI",
      }),
    ).toBe("CLIProxyAPI");

    expect(
      formatToolAccountName({
        profileId: "openai:5eed0002-7e57-4a22-8b0b-c0ffee000002",
        provider: "openai",
        providerDisplayName: "OpenAI",
        email: "owner@example.com",
        accountKind: "api",
      }),
    ).toBe("OpenAI (API key)");

    expect(
      formatToolAccountName({
        profileId: "openai:work",
        provider: "openai",
        providerDisplayName: "OpenAI",
      }),
    ).toBe("OpenAI");
  });
});
