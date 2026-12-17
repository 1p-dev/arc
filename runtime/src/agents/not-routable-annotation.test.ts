import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { FIXTURE_PROVIDER_IDS } from "../canon/fixture-providers.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { collectChatRowDecisions, collectNotRoutableAnnotations } from "./not-routable-annotation.js";
import { closeRoutingStore, setModelNotRoutable, setModelSwitch, setRoutingDbPathForTests } from "./routing/store.js";

const HOUR = 60 * 60 * 1000;

const withSubscription: AuthProfileStore = {
  version: 1,
  // Placed when each key was added, beside the subscription.
  accountPlace: { "anthropic:work": "not_routable", "openai:key": "not_routable" },
  profiles: {
    "anthropic:max": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
    "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
    "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
  },
};

describe("which providers' models Player One may not pick by itself (models.list)", () => {
  it("marks a provider whose every account was placed out, and leaves the subscription's provider alone", async () => {
    await withStateDirEnv("not-routable-annotation-", async () => {
      saveAuthProfileStore(withSubscription);
      const lookup = collectNotRoutableAnnotations();
      expect(lookup("anthropic")).toBeUndefined();
      expect(lookup("openai")).toEqual({ level: "account", reason: "placed_not_routable" });
    });
  });

  it("marks nothing once the key is placed routable", async () => {
    await withStateDirEnv("not-routable-annotation-placed-", async () => {
      saveAuthProfileStore({ ...withSubscription, accountPlace: { "openai:key": "routable" } });
      expect(collectNotRoutableAnnotations()("openai")).toBeUndefined();
    });
  });

  it("marks nothing on an instance with only keys (no place is stored for a key with nothing beside it)", async () => {
    await withStateDirEnv("not-routable-annotation-keys-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
          "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
        },
      });
      const lookup = collectNotRoutableAnnotations();
      expect(lookup("anthropic")).toBeUndefined();
      expect(lookup("openai")).toBeUndefined();
    });
  });
});

describe("the model level of the same mark", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "marks a model in the Not routable list at the model level, and the rest of its provider alone",
    async () => {
      await withStateDirEnv("not-routable-annotation-model-", async () => {
        saveAuthProfileStore(withSubscription);
        setRoutingDbPathForTests(":memory:");
        try {
          setModelNotRoutable("anthropic/claude-opus-5", true);
          const lookup = collectNotRoutableAnnotations();
          expect(lookup("anthropic", "claude-opus-5")).toEqual({ level: "model", reason: "model_placed_not_routable" });
          expect(lookup("anthropic", "claude-sonnet-5")).toBeUndefined();
        } finally {
          closeRoutingStore();
          setRoutingDbPathForTests(null);
        }
      });
    },
  );

  it("reports the account's level when both the account and the model are kept out", async () => {
    await withStateDirEnv("not-routable-annotation-both-", async () => {
      saveAuthProfileStore(withSubscription);
      setRoutingDbPathForTests(":memory:");
      try {
        setModelNotRoutable("openai/gpt-6", true);
        expect(collectNotRoutableAnnotations()("openai", "gpt-6")).toEqual({
          level: "account",
          reason: "placed_not_routable",
        });
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });
  });
});

describe("a model allowed one by one, and every row's phrase and deciding level (models.list)", () => {
  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("marks a model allowed on a kept-out key that bills as waiting for the operator's OK, naming the key", async () => {
    await withStateDirEnv("not-routable-annotation-needs-ok-", async () => {
      saveAuthProfileStore(withSubscription);
      setRoutingDbPathForTests(":memory:");
      try {
        setModelSwitch("chat", "openai/gpt-6-mini", "always");
        expect(collectNotRoutableAnnotations()("openai", "gpt-6-mini")).toEqual({
          level: "account",
          reason: "placed_not_routable",
          needsOk: true,
          needsOkAccount: "openai:key",
        });
        expect(collectChatRowDecisions()("openai", "gpt-6-mini")).toEqual({
          decidedBy: "account",
          billing: "pay_per_use",
        });
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "does not mark a model the operator allowed on a kept-out account that cannot bill, and says the allowed level decided it",
    async () => {
      await withStateDirEnv("not-routable-annotation-allowed-", async () => {
        // The Claude sign-in alone, kept out of chat: in the plan, so it cannot bill.
        saveAuthProfileStore({
          version: 1,
          accountPlace: { "anthropic:max": "not_routable" },
          profiles: { "anthropic:max": withSubscription.profiles["anthropic:max"] },
        });
        setRoutingDbPathForTests(":memory:");
        try {
          setModelSwitch("chat", "anthropic/opus-mini", "always");
          expect(collectNotRoutableAnnotations()("anthropic", "opus-mini")).toBeUndefined();
          expect(collectNotRoutableAnnotations()("anthropic", "opus")).toEqual({
            level: "account",
            reason: "placed_not_routable",
          });
          const decide = collectChatRowDecisions();
          expect(decide("anthropic", "opus-mini")).toMatchObject({ decidedBy: "allowed" });
        } finally {
          closeRoutingStore();
          setRoutingDbPathForTests(null);
        }
      });
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "gives each row the phrase of its account and the level that decided it, in the canon's order",
    async () => {
      await withStateDirEnv("not-routable-annotation-decisions-", async () => {
        saveAuthProfileStore(withSubscription);
        setRoutingDbPathForTests(":memory:");
        try {
          setModelNotRoutable("anthropic/claude-opus-5", true);
          const decide = collectChatRowDecisions();
          // A Claude sign-in serves the provider inside the plan; its blocked model says blocked.
          expect(decide("anthropic", "claude-sonnet-5")).toEqual({ decidedBy: "nothing", billing: "in_your_plan" });
          expect(decide("anthropic", "claude-opus-5")).toEqual({ decidedBy: "blocked", billing: "in_your_plan" });
          // A key kept out by its account says the account, and bills per use.
          expect(decide("openai", "gpt-6")).toEqual({ decidedBy: "account", billing: "pay_per_use" });
          // Off is the availability family's, and wins over every other level.
          expect(decide("openai", "gpt-6", { off: true })).toEqual({ decidedBy: "off", billing: "pay_per_use" });
        } finally {
          closeRoutingStore();
          setRoutingDbPathForTests(null);
        }
      });
    },
  );

  it("reads a fixture provider's rows as free: they bill nothing, so no pay per use phrase", async () => {
    await withStateDirEnv("not-routable-annotation-fixture-", async () => {
      saveAuthProfileStore(withSubscription);
      setRoutingDbPathForTests(":memory:");
      try {
        const decide = collectChatRowDecisions();
        for (const provider of FIXTURE_PROVIDER_IDS) {
          expect(decide(provider, "any-model").billing).toBe("free");
        }
        expect(decide("openai", "gpt-6").billing).toBe("pay_per_use");
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });
  });
});
