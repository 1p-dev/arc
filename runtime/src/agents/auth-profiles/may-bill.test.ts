import { describe, expect, it } from "vitest";
import { storedProfileBill, storedProfilePlanOverage } from "./may-bill.js";
import { storedProfileCanBill } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

const ID = "anthropic:plan";

function plan(paidExtra?: "on" | "off", provider = "anthropic"): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [ID]: {
        type: "oauth",
        provider,
        access: "a",
        refresh: "r",
        expires: Date.now() + 3_600_000,
        ...(paidExtra ? { metadata: { paidExtra } } : {}),
      },
    },
  };
}

describe("storedProfileBill", () => {
  it("reads a plan by what its provider said of usage past it, and one that said nothing as one that may bill", () => {
    expect(storedProfileBill(plan("on"), ID)).toBe("bills");
    expect(storedProfileBill(plan("off"), ID)).toBe("cannot_bill");
    expect(storedProfileBill(plan(), ID)).toBe("may_bill");
    expect(storedProfileBill(plan(undefined, "openai-codex"), ID)).toBe("may_bill");
  });

  it.each(["xiaomi-token-plan", "modelstudio", "volcengine-plan"])(
    "%s: its published terms bill nothing past the plan, and the account's own answer still wins",
    (provider) => {
      expect(storedProfileBill(plan(undefined, provider), ID)).toBe("cannot_bill");
      expect(storedProfileBill(plan("on", provider), ID)).toBe("bills");
    },
  );

  it.each(["volcengine", "volcengine-plan"])(
    "a key shared by a plan and its vendor, stored as %s, is read by the provider the model runs on",
    (provider) => {
      const shared: AuthProfileStore = {
        version: 1,
        profiles: { "shared:key": { type: "api_key", provider, key: "sample-key" } }, // secret-scan-ok: inert fixture
      };
      expect(storedProfileBill(shared, "shared:key", "sample-model", "volcengine-plan")).toBe("cannot_bill");
      expect(storedProfileBill(shared, "shared:key", "sample-model", "volcengine")).toBe("bills");
    },
  );

  it.each(["cloud-ollama", "minimax-portal", "qianfan-token-plan", "kimi"])(
    "%s: a plan that bills past itself, or may, may bill",
    (provider) => {
      expect(storedProfileBill(plan(undefined, provider), ID)).toBe("may_bill");
    },
  );

  it("leaves the use of a plan as it is: one that said nothing is still used as a plan", () => {
    expect(storedProfileCanBill(plan(), ID)).toBe(false);
  });

  it("reads a key, and an account it does not know, as one that bills", () => {
    const key: AuthProfileStore = {
      version: 1,
      profiles: { "openai:key": { type: "api_key", provider: "openai", key: "sample-key" } }, // secret-scan-ok: inert fixture
    };
    expect(storedProfileBill(key, "openai:key")).toBe("bills");
    expect(storedProfileBill(key, "openai:gone")).toBe("bills");
  });

  it("takes the operator's own Flat rate on a connection as the answer", () => {
    const router: AuthProfileStore = {
      version: 1,
      profiles: { "my-router:default": { type: "api_key", provider: "my-router", key: "sample-key" } }, // secret-scan-ok: inert fixture
      ownerBilling: {
        "my-router:default": { default: { mode: "flat_rate", at: "2026-12-01T00:00:00.000Z", by: "operator" } },
      },
    };
    expect(storedProfileBill(router, "my-router:default")).toBe("cannot_bill");
  });

  it("classifies plan overage risk as charges, unknown, or undefined once answered or overage is none", () => {
    expect(storedProfilePlanOverage(plan(undefined, "cloud-ollama"), ID)).toBe("charges");
    expect(storedProfilePlanOverage(plan(undefined, "minimax-portal"), ID)).toBe("charges");
    expect(storedProfilePlanOverage(plan(undefined, "kimi"), ID)).toBe("unknown");
    expect(storedProfilePlanOverage(plan(undefined, "opencode-go"), ID)).toBe("unknown");
    expect(storedProfilePlanOverage(plan(undefined, "anthropic"), ID)).toBe("unknown");
    expect(storedProfilePlanOverage(plan("off", "anthropic"), ID)).toBeUndefined();
    expect(storedProfilePlanOverage(plan("on", "anthropic"), ID)).toBeUndefined();
    expect(storedProfilePlanOverage(plan(undefined, "volcengine-plan"), ID)).toBeUndefined();
  });
});
