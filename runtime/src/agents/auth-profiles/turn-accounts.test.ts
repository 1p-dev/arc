import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./types.js";

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...real,
    curatedProviderAccount: (provider: string) =>
      provider === "fixture-one-account" ? { noAccountRotation: true as const } : real.curatedProviderAccount(provider),
  };
});

const { currentTurnAccounts, heldTurnAccount, noteTurnAccount, underTurnAccounts, withTurnAccounts } =
  await import("./turn-accounts.js");

const ONE = "fixture-one-account";
const FREE = "fixture-many-accounts";
const store = (over: Partial<AuthProfileStore> = {}) =>
  ({
    version: 1,
    profiles: {
      [`${ONE}:a`]: { type: "api_key", provider: ONE, key: "key-a" }, // secret-scan-ok: inert fixture
      [`${FREE}:a`]: { type: "api_key", provider: FREE, key: "key-b" }, // secret-scan-ok: inert fixture
    },
    ...over,
  }) as AuthProfileStore;

describe("the account a turn is held to at a provider that allows no move between accounts", () => {
  it("is the one it used there, for that provider alone", () => {
    withTurnAccounts(() => {
      const accounts = currentTurnAccounts();
      noteTurnAccount(accounts, ONE, `${ONE}:a`);
      noteTurnAccount(accounts, FREE, `${FREE}:a`);
      expect(heldTurnAccount(accounts, { store: store(), provider: ONE })).toBe(`${ONE}:a`);
      expect(heldTurnAccount(accounts, { store: store(), provider: FREE })).toBeUndefined();
    });
  });

  it("is let go when that account is switched off", () => {
    withTurnAccounts(() => {
      noteTurnAccount(currentTurnAccounts(), ONE, `${ONE}:a`);
      const off = store({ operatorDisabled: { [`${ONE}:a`]: { setAt: 1 } } });
      expect(heldTurnAccount(currentTurnAccounts(), { store: off, provider: ONE })).toBeUndefined();
    });
  });

  it("belongs to one turn: another starts with none, and a lane's task has the one it is given", () => {
    withTurnAccounts(() => {
      const accounts = currentTurnAccounts();
      noteTurnAccount(accounts, ONE, `${ONE}:a`);
      withTurnAccounts(() => expect(currentTurnAccounts()?.size).toBe(0));
      underTurnAccounts(undefined, () => expect(currentTurnAccounts()).toBeUndefined());
      underTurnAccounts(accounts, () => expect(currentTurnAccounts()).toBe(accounts));
    });
    expect(currentTurnAccounts()).toBeUndefined();
  });
});
