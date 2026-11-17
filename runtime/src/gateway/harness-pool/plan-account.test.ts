import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";
import { harnessPoolHasPlanAccount } from "./plan-account.js";

// Whether Arc holds a plan account for a harness, which decides whether the harness goes through Arc's endpoint
// (`acp/control-plane/harness-endpoint.ts`): an account of its own list that cannot bill, resting or not. A key that
// can bill never routes a harness by itself, not even one the operator put in the list.

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function store(profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return { version: 1, profiles, ...extra } as unknown as AuthProfileStore;
}

const signIn = {
  type: "oauth",
  provider: "anthropic",
  access: "tok",
  refresh: "r",
  expires: NOW + HOUR,
};
const apiKey = { type: "api_key", provider: "anthropic", key: "sk-test" }; // secret-scan-ok: a test fixture

function has(s: AuthProfileStore, providers = ["anthropic"], record?: HarnessPoolRecord): boolean {
  return harnessPoolHasPlanAccount({
    harness: "claude",
    store: s,
    now: NOW,
    readProviders: () => providers,
    readList: (harness, st) =>
      harnessPoolList({ harness, record, store: st, familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) }),
  });
}

describe("a harness's plan account", () => {
  it("is a sign-in in its pool, resting or not", () => {
    expect(has(store({ "anthropic:work": signIn }))).toBe(true);
    expect(
      has(
        store(
          { "anthropic:work": signIn },
          { usageStats: { "anthropic:work": { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "5h-limit" } } },
        ),
      ),
    ).toBe(true);
  });

  it("is never a key that can bill, so a harness with only such keys keeps its own login", () => {
    expect(has(store({ "anthropic:key": apiKey }))).toBe(false);
    // Not even one the operator put in the list with their yes: it serves a session already routed, in its place.
    const withYes = {
      accounts: [
        { profileId: "anthropic:key", yes: { at: NOW, via: "page" as const, phrase: "pay_per_use" as const } },
      ],
    };
    expect(has(store({ "anthropic:key": apiKey }), ["anthropic"], withYes)).toBe(false);
  });

  it("is not a sign-in someone took out of the harness's list", () => {
    expect(has(store({ "anthropic:work": signIn }), ["anthropic"], { accounts: [], out: ["anthropic:work"] })).toBe(
      false,
    );
  });

  it("is none for a pool with no accounts, or a provider the harness's pool does not name", () => {
    expect(has(store({}))).toBe(false);
    expect(has(store({ "anthropic:work": signIn }), ["openai-codex"])).toBe(false);
    expect(has(store({ "anthropic:work": signIn }), [])).toBe(false);
  });

  it("is read in the provider the harness's model comes from, not in a later one of its rule", () => {
    // A rule whose first model is another provider's: the harness calls that provider, so a sign-in further down the
    // chain does not route it.
    expect(has(store({ "anthropic:work": signIn }), ["openai", "anthropic"])).toBe(false);
    expect(has(store({ "anthropic:work": signIn }), ["anthropic", "openai"])).toBe(true);
  });

  it("is not an account the operator parked", () => {
    expect(
      has(store({ "anthropic:work": signIn }, { operatorDisabled: { "anthropic:work": { at: NOW - HOUR } } } as never)),
    ).toBe(false);
  });
});
