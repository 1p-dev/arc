import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";

// The LLM endpoint names its model on purpose and leaves the account to the
// runtime's own pick, which names chat as its kind (protocol-proxy-inference.ts,
// `resolveForwardableAuth`). This is that pick, unmocked: an account the rule
// lets serve chat by itself is taken before one kept out, even where the
// operator's account order lists the kept-out one first, and a provider whose
// every account is kept out still serves the model named.

function keys(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai:billed": { type: "api_key", provider: "openai", key: "sk-kept-out" }, // secret-scan-ok
      "openai:work": { type: "api_key", provider: "openai", key: "sk-automatic" }, // secret-scan-ok
    },
    order: { openai: ["openai:billed", "openai:work"] },
    ...extra,
  };
}

describe("the LLM endpoint's account pick", () => {
  it("takes the automatic account before the kept-out one the order lists first", async () => {
    const store = keys({ accountPlace: { "openai:billed": "not_routable" } });
    const auth = await resolveApiKeyForProvider({ provider: "openai", store, routableFor: "chat", apiKeyOnly: true });
    expect(auth.profileId).toBe("openai:work");
  });

  it("serves the model named on a provider whose every account is kept out", async () => {
    const store = keys({ accountPlace: { "openai:billed": "not_routable", "openai:work": "not_routable" } });
    const auth = await resolveApiKeyForProvider({ provider: "openai", store, routableFor: "chat", apiKeyOnly: true });
    expect(auth.profileId).toBe("openai:billed");
  });
});
