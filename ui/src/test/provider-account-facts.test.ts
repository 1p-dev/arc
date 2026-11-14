import { describe, expect, it } from "vitest";
import { buildAccountFacts } from "@/components/provider-detail/account-facts";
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
});
