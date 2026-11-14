import { describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { collectNotRoutableAnnotations } from "./not-routable-annotation.js";
import { closeRoutingStore, setModelNotRoutable, setRoutingDbPathForTests } from "./routing/store.js";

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
  it("marks a model in the Not routable list at the model level, and the rest of its provider alone", async () => {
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
  });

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
