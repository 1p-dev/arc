import { beforeEach, describe, expect, it } from "vitest";
import {
  findGroupLikeAllowFromEntries,
  GROUP_POLICY_BLOCKED_LABEL,
  resetGroupLikeAllowFromEntryWarningsForTesting,
  resetMissingProviderGroupPolicyFallbackWarningsForTesting,
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
  resolveRuntimeGroupPolicy,
  warnGroupLikeAllowFromEntriesOnce,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "./runtime-group-policy.js";

beforeEach(() => {
  resetMissingProviderGroupPolicyFallbackWarningsForTesting();
  resetGroupLikeAllowFromEntryWarningsForTesting();
});

describe("findGroupLikeAllowFromEntries", () => {
  it("flags an entry matching a configured group id", () => {
    expect(
      findGroupLikeAllowFromEntries({
        groupAllowFrom: ["+442079460123", "120363400000000001@g.us"],
        groupIds: ["120363400000000001@g.us"],
      }),
    ).toEqual(["120363400000000001@g.us"]);
  });

  it("flags an entry matching the channel shape test even with no groups map", () => {
    expect(
      findGroupLikeAllowFromEntries({
        groupAllowFrom: ["120363400000000001@g.us"],
        looksLikeGroupId: (entry) => entry.endsWith("@g.us"),
      }),
    ).toEqual(["120363400000000001@g.us"]);
  });

  it("leaves plain senders and the wildcard alone", () => {
    expect(
      findGroupLikeAllowFromEntries({
        groupAllowFrom: ["+442079460123", "*"],
        groupIds: ["120363400000000001@g.us", "*"],
        looksLikeGroupId: (entry) => entry.endsWith("@g.us"),
      }),
    ).toEqual([]);
  });

  it("returns nothing for an empty or absent list", () => {
    expect(findGroupLikeAllowFromEntries({ groupAllowFrom: [] })).toEqual([]);
    expect(findGroupLikeAllowFromEntries({})).toEqual([]);
  });
});

describe("warnGroupLikeAllowFromEntriesOnce", () => {
  it("warns once per provider/account and names the correct destination", () => {
    const messages: string[] = [];
    const warn = () =>
      warnGroupLikeAllowFromEntriesOnce({
        providerKey: "whatsapp",
        accountId: "default",
        entries: ["120363400000000001@g.us"],
        log: (message) => messages.push(message),
      });

    expect(warn()).toBe(true);
    expect(warn()).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("channels.whatsapp.groupAllowFrom");
    expect(messages[0]).toContain("120363400000000001@g.us");
    expect(messages[0]).toContain("channels.whatsapp.groups");
  });

  it("stays silent when there is nothing to report", () => {
    const messages: string[] = [];
    expect(
      warnGroupLikeAllowFromEntriesOnce({
        providerKey: "whatsapp",
        entries: [],
        log: (message) => messages.push(message),
      }),
    ).toBe(false);
    expect(messages).toEqual([]);
  });
});

describe("resolveRuntimeGroupPolicy", () => {
  it.each([
    {
      title: "fails closed when provider config is missing and no defaults are set",
      params: { providerConfigPresent: false },
      expectedPolicy: "allowlist",
      expectedFallbackApplied: true,
    },
    {
      title: "keeps configured fallback when provider config is present",
      params: { providerConfigPresent: true, configuredFallbackPolicy: "open" as const },
      expectedPolicy: "open",
      expectedFallbackApplied: false,
    },
    {
      title: "ignores global defaults when provider config is missing",
      params: {
        providerConfigPresent: false,
        defaultGroupPolicy: "disabled" as const,
        configuredFallbackPolicy: "open" as const,
        missingProviderFallbackPolicy: "allowlist" as const,
      },
      expectedPolicy: "allowlist",
      expectedFallbackApplied: true,
    },
  ])("$title", ({ params, expectedPolicy, expectedFallbackApplied }) => {
    const resolved = resolveRuntimeGroupPolicy(params);
    expect(resolved.groupPolicy).toBe(expectedPolicy);
    expect(resolved.providerMissingFallbackApplied).toBe(expectedFallbackApplied);
  });
});

describe("resolveOpenProviderRuntimeGroupPolicy", () => {
  it("uses open fallback when provider config exists", () => {
    const resolved = resolveOpenProviderRuntimeGroupPolicy({
      providerConfigPresent: true,
    });
    expect(resolved.groupPolicy).toBe("open");
    expect(resolved.providerMissingFallbackApplied).toBe(false);
  });
});

describe("resolveAllowlistProviderRuntimeGroupPolicy", () => {
  it("uses allowlist fallback when provider config exists", () => {
    const resolved = resolveAllowlistProviderRuntimeGroupPolicy({
      providerConfigPresent: true,
    });
    expect(resolved.groupPolicy).toBe("allowlist");
    expect(resolved.providerMissingFallbackApplied).toBe(false);
  });
});

describe("resolveDefaultGroupPolicy", () => {
  it("returns channels.defaults.groupPolicy when present", () => {
    const resolved = resolveDefaultGroupPolicy({
      channels: { defaults: { groupPolicy: "disabled" } },
    });
    expect(resolved).toBe("disabled");
  });
});

describe("warnMissingProviderGroupPolicyFallbackOnce", () => {
  it("logs only once per provider/account key", () => {
    const lines: string[] = [];
    const first = warnMissingProviderGroupPolicyFallbackOnce({
      providerMissingFallbackApplied: true,
      providerKey: "runtime-policy-test",
      accountId: "account-a",
      blockedLabel: GROUP_POLICY_BLOCKED_LABEL.room,
      log: (message) => lines.push(message),
    });
    const second = warnMissingProviderGroupPolicyFallbackOnce({
      providerMissingFallbackApplied: true,
      providerKey: "runtime-policy-test",
      accountId: "account-a",
      blockedLabel: GROUP_POLICY_BLOCKED_LABEL.room,
      log: (message) => lines.push(message),
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("channels.runtime-policy-test is missing");
    expect(lines[0]).toContain("room messages blocked");
  });
});
