// Player One AI (A-1201-11, trust review of #782, P3-1 and the lead's money fix): the plan row sends the in-use plan's
// real model id and is priced at $0, so while a plan's model is offered only that plan's account serves Player One
// Provider: not another plan's key, and not the operator's own key, which bills per use.
import { afterEach, describe, expect, it } from "vitest";
import { setPlayerOnePlanIdInUse } from "../providers/player-one-plan-in-use.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

const planKey = (planId: string) => ({
  type: "api_key" as const,
  provider: "player-one-provider",
  keyRef: { source: "vault" as const, provider: "player-one", id: `item-${planId}` },
  metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: planId },
});

const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "player-one-provider:plan-trial": planKey("trial"),
    "player-one-provider:plan-pro": planKey("pro"),
    "player-one-provider:default": {
      type: "api_key",
      provider: "player-one-provider",
      key: "operator-fixture", // secret-scan-ok: inert fixture
    },
  },
  usageStats: {
    "player-one-provider:plan-pro": { lastUsed: 0 },
    "player-one-provider:plan-trial": { lastUsed: 10 },
    "player-one-provider:default": { lastUsed: 20 },
  },
};

afterEach(() => setPlayerOnePlanIdInUse(undefined));

describe("the account order of Player One Provider with plan accounts", () => {
  it("serves the plan row from the in-use plan's account, never another plan's or the operator's key", () => {
    expect(resolveAuthProfileOrder({ store, provider: "player-one-provider" })).toEqual([
      "player-one-provider:plan-pro",
      "player-one-provider:plan-trial",
      "player-one-provider:default",
    ]);
    setPlayerOnePlanIdInUse("trial");
    expect(resolveAuthProfileOrder({ store, provider: "player-one-provider" })).toEqual([
      "player-one-provider:plan-trial",
    ]);
    expect(
      resolveAuthProfileOrder({
        store: { ...store, order: { "player-one-provider": ["player-one-provider:plan-pro"] } },
        provider: "player-one-provider",
      }),
    ).toEqual([]);
  });
});
