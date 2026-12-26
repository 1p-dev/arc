/**
 * The free trial gives way to the person's own account: the last step of adding proposes chat on beside a trial. Nothing
 * that bills is used before they confirm it, an add with no such step stays as it was, and a paid plan still covers chat.
 */
import { describe, expect, it } from "vitest";
import {
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import { chatUseEndsTrial } from "../providers/player-one-plans-own-chat.js";
import {
  accountUsedFor,
  planCoverage,
  readAccountPlace,
  readAccountYes,
  writeNewAccountPlacements,
} from "./routability.js";
import type { AuthProfileStore } from "./types.js";

const TRIAL = `${PLAYER_ONE_TRIAL_PROVIDER_ID}:plan-trial`;
const PAID = `${PLAYER_ONE_PROVIDER_ID}:plan-pro`;
const KEY = "openai:key";
const NOW = 1_765_000_000_000;

function planAccount(provider: string, planId: string): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider,
    key: "fixture-plan-key", // secret-scan-ok: inert fixture
    metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, playerOnePlanId: planId },
  };
}

function storeWith(...plans: string[]): AuthProfileStore {
  return {
    version: 1,
    accountYesSince: NOW - 1,
    profiles: {
      ...(plans.includes(TRIAL) ? { [TRIAL]: planAccount(PLAYER_ONE_TRIAL_PROVIDER_ID, "trial") } : {}),
      ...(plans.includes(PAID) ? { [PAID]: planAccount(PLAYER_ONE_PROVIDER_ID, "pro") } : {}),
      [KEY]: { type: "api_key", provider: "openai", key: "fixture-key" }, // secret-scan-ok: inert fixture
    },
  };
}

const chatOf = (store: AuthProfileStore) =>
  accountUsedFor({ store, profileId: KEY, now: NOW })?.find((row) => row.kind === "chat");

describe("adding an own account beside the free trial", () => {
  it("proposes chat on in the last step, and holds it until it is confirmed", () => {
    const store = storeWith(TRIAL);
    expect(planCoverage({ store, excludeProfileId: KEY, now: NOW }).get("chat")).toEqual([TRIAL]);
    const chat = writeNewAccountPlacements({ store, profileId: KEY, holdBillingUses: true, now: NOW }).find(
      (placement) => placement.kind === "chat",
    );
    expect(chat).toMatchObject({ proposed: "routable", place: "not_routable", held: true, phrase: "pay_per_use" });
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
    expect(readAccountYes(store, KEY, "chat")).toBeUndefined();
    expect(chatOf(store)).toMatchObject({
      proposed: "routable",
      held: true,
      routable: false,
      why: "held",
      endsTrial: true,
    });
  });

  it("an add with no last step keeps chat off beside the trial, so no key that bills starts by itself", () => {
    const store = storeWith(TRIAL);
    writeNewAccountPlacements({ store, profileId: KEY, yes: { via: "add" }, now: NOW });
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
    expect(readAccountYes(store, KEY, "chat")).toBeUndefined();
    // No step is open, so there is nothing to say about the trial.
    expect(chatOf(store)).not.toHaveProperty("endsTrial");
  });

  it.each([
    { name: "a paid plan", plans: [PAID], endsTrial: undefined },
    { name: "a paid plan beside the trial", plans: [TRIAL, PAID], endsTrial: true },
  ])("$name still covers chat", ({ plans, endsTrial }) => {
    const store = storeWith(...plans);
    const chat = writeNewAccountPlacements({ store, profileId: KEY, holdBillingUses: true, now: NOW }).find(
      (placement) => placement.kind === "chat",
    );
    expect(chat).toMatchObject({ proposed: "not_routable", place: "not_routable", held: false });
    expect(chatOf(store)).toMatchObject({ proposed: "not_routable", why: "plan_covers" });
    // Chat switched on there still ends a trial that is stored.
    expect(chatOf(store)?.endsTrial).toBe(endsTrial);
  });
});

describe("whether switching an account on for chat ends the trial", () => {
  const context = { switchedOffProviders: new Set<string>(), getProvider: () => undefined, now: NOW };
  const added = (...plans: string[]) => {
    const store = storeWith(...plans);
    writeNewAccountPlacements({ store, profileId: KEY, yes: { via: "add" }, now: NOW });
    return store;
  };

  it("is said with no last step open too, only while a trial is stored", () => {
    expect(chatUseEndsTrial(added(TRIAL), KEY, context)).toBe(true);
    expect(chatUseEndsTrial(added(PAID), KEY, context)).toBe(false);
    expect(chatUseEndsTrial(added(), KEY, context)).toBe(false);
  });

  it("is not said of an account that is on for chat already, nor of one switched off", () => {
    const on = added(TRIAL);
    on.accountPlace = { [KEY]: "routable" };
    on.accountYes = { [KEY]: { chat: { by: "operator", at: NOW, via: "page", phrase: "pay_per_use" } } };
    expect(chatUseEndsTrial(on, KEY, context)).toBe(false);
    expect(chatUseEndsTrial(added(TRIAL), KEY, { ...context, switchedOffProviders: new Set(["openai"]) })).toBe(false);
  });
});
