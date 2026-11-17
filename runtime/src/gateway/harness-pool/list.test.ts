import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessPoolList, parseHarnessPoolRecord, usableListedAccounts, type HarnessPoolRecord } from "./list.js";

// A harness's own list of accounts (Frank, 2026-11-17): its family's plan accounts join by themselves, a later sign-in
// too; nothing else is in it until someone adds it; an account that bills only with a yes that holds; the list's order
// is the try order. The family is the provider plugin's word, doubled here as Anthropic's and the ChatGPT sign-in's.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const signIn = (provider: string, name: string) => ({
  type: "oauth",
  provider,
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + HOUR,
});
const key = (provider: string) => ({ type: "api_key", provider, key: "sk-test" }); // secret-scan-ok: a test fixture

function store(profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return { version: 1, profiles, ...extra } as unknown as AuthProfileStore;
}

const family = (provider: string) =>
  provider === "anthropic" ? ["claude"] : provider === "openai-codex" ? ["codex"] : [];

function list(harness: string, s: AuthProfileStore, record?: HarnessPoolRecord) {
  return harnessPoolList({ harness, record, store: s, familyHarnessesOf: family });
}

const ids = (accounts: Array<{ profileId: string }>) => accounts.map((account) => account.profileId);

describe("a harness's list of accounts", () => {
  it("holds its own family's plan accounts by themselves, in the provider's order, and no one else's", () => {
    const s = store(
      {
        "anthropic:home": signIn("anthropic", "home"),
        "anthropic:work": signIn("anthropic", "work"),
        "anthropic:key": key("anthropic"),
        "openai-codex:chatgpt": signIn("openai-codex", "chatgpt"),
        "openai:key": key("openai"),
      },
      { order: { anthropic: ["anthropic:work", "anthropic:home"] } },
    );

    expect(ids(list("claude", s))).toEqual(["anthropic:work", "anthropic:home"]);
    expect(list("claude", s).every((account) => account.family && !account.canBill)).toBe(true);
    expect(ids(list("codex", s))).toEqual(["openai-codex:chatgpt"]);
    // A harness no provider names as its family's has nothing in it until someone adds it.
    expect(list("gemini", s)).toEqual([]);
  });

  it("takes in a sign-in made later, ahead of the first account that can bill, and keeps out one someone took out", () => {
    const s = store({
      "anthropic:work": signIn("anthropic", "work"),
      "anthropic:new": signIn("anthropic", "new"),
      "openai:key": key("openai"),
    });
    const record: HarnessPoolRecord = {
      accounts: [
        { profileId: "anthropic:work" },
        { profileId: "openai:key", yes: { at: NOW, via: "page", phrase: "pay_per_use" } },
      ],
    };

    expect(ids(list("claude", s, record))).toEqual(["anthropic:work", "anthropic:new", "openai:key"]);
    expect(ids(list("claude", s, { ...record, out: ["anthropic:new"] }))).toEqual(["anthropic:work", "openai:key"]);
  });

  it("keeps a stored list's order, and leaves out an account that is gone", () => {
    const s = store({ "anthropic:a": signIn("anthropic", "a"), "anthropic:b": signIn("anthropic", "b") });
    const record = {
      accounts: [{ profileId: "anthropic:b" }, { profileId: "anthropic:gone" }, { profileId: "anthropic:a" }],
    };

    expect(ids(list("claude", s, record))).toEqual(["anthropic:b", "anthropic:a"]);
  });

  it("never uses an account that bills without a yes that holds for how it bills now", () => {
    const s = store({ "anthropic:key": key("anthropic"), "anthropic:work": signIn("anthropic", "work") });
    const withYes = list("claude", s, {
      accounts: [{ profileId: "anthropic:key", yes: { at: NOW, via: "card", phrase: "pay_per_use" } }],
    });
    const noYes = list("claude", s, { accounts: [{ profileId: "anthropic:key" }] });
    const otherBilling = list("claude", s, {
      accounts: [{ profileId: "anthropic:key", yes: { at: NOW, via: "card", phrase: "plan_can_cost_extra" } }],
    });

    expect(usableListedAccounts(withYes, "anthropic")).toEqual(["anthropic:work", "anthropic:key"]);
    expect(noYes.find((account) => account.profileId === "anthropic:key")?.needsOk).toBe(true);
    expect(usableListedAccounts(noYes, "anthropic")).toEqual(["anthropic:work"]);
    expect(usableListedAccounts(otherBilling, "anthropic")).toEqual(["anthropic:work"]);
  });

  it("reads a stored list leniently: an entry that is not one goes, the rest stay", () => {
    expect(
      parseHarnessPoolRecord({
        accounts: [
          { profileId: "a" },
          { profileId: "" },
          "b",
          { profileId: "a" },
          { profileId: "c", yes: { at: "x" } },
        ],
        out: ["d", 3, "d"],
      }),
    ).toEqual({ accounts: [{ profileId: "a" }, { profileId: "c" }], out: ["d"] });
    expect(parseHarnessPoolRecord(undefined)).toBeUndefined();
  });
});
