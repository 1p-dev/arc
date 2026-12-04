import { describe, expect, it } from "vitest";
import { PROVIDER_LABELS, usageProviders } from "../infra/provider-usage.shared.js";
import {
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

  it("falls back to the sign-in email before the profile id", () => {
    expect(describeProviderAccount({ provider: "xai", profileId: "xai:default", email: "d4@example.com" }).subject).toBe(
      "xAI (d4@example.com)",
    );
    // The operator's own name still wins over the address.
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        accountName: "Grok work",
        email: "d4@example.com",
      }).subject,
    ).toBe("xAI (Grok work)");
  });

  it("falls back to the profile id only when nothing else names the account", () => {
    // The 2026-09-15 report: this row said "default" and nothing else.
    expect(describeProviderAccount({ provider: "xai", profileId: "xai:default" }).subject).toBe("xAI (default)");
  });

  it("never renders the account alone, and never stutters the provider", () => {
    const described = describeProviderAccount({ provider: "xai", profileId: "xai:xai" });
    expect(described.subject).toBe("xAI");
    expect(described.account).toBeUndefined();
    expect(describeProviderAccount({ provider: "anthropic" }).subject).toBe("Claude");
  });

  it("recovers the provider from the profile id when the credential has none", () => {
    // `credential?.provider ?? profileId.split(":")[0]` is how the auth layer
    // fills this in; an empty provider must not become the subject.
    expect(describeProviderAccount({ profileId: "openai-codex:work" }).subject).toBe("ChatGPT subscription (work)");
    expect(describeProviderAccount({}).subject).toBe("Provider");
    expect(describeProviderAccount({ provider: "", profileId: "" }).subject).toBe("Provider");
  });

  it("exposes the subject alone for callers that only interpolate it", () => {
    expect(providerAccountSubject({ provider: "xai", profileId: "xai:default" })).toBe("xAI (default)");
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

  it("formats :via: accounts with human display name + via <label>", () => {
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
      }).subject,
    ).toBe("Claude (a1) · via CLIProxyAPI");

    expect(
      describeProviderAccount({
        profileId: "google-antigravity:via:cliproxy:a8",
      }).subject,
    ).toBe("Google Antigravity (a8) · via CLIProxyAPI");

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

  it("formats provider tool card labels without raw via:cliproxy:a1 while preserving direct profiles", () => {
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
    ).toBe("Google Antigravity (a8) · via CLIProxyAPI");

    expect(
      formatToolAccountName({
        profileId: "cliproxy:default",
        provider: "cliproxy",
        providerDisplayName: "CLIProxyAPI",
      }),
    ).toBe("CLIProxyAPI");

    expect(
      formatToolAccountName({
        profileId: "openai:work",
        provider: "openai",
        providerDisplayName: "OpenAI",
      }),
    ).toBe("OpenAI (work)");
  });
});
