import { describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { collectNotRoutableAnnotations } from "./not-routable-annotation.js";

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
