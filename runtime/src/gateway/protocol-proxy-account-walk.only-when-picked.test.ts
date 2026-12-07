import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";

// T-1207 on Arc's endpoint (harness requests): a harness asking for xai/grok-4.7 is not the pick of the only-when-picked
// key. With the sign-in placed for chat and off in Arc, the walk hands out no account of the provider (review, MC).

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));

vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: auth.resolveApiKeyForProvider,
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => ({ version: 1, profiles: {} }) }));

const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");

const HOUR = 60 * 60 * 1000;
const XAI_ROW = {
  provider: "xai",
  api: "openai-completions",
  baseUrl: KNOWN_PROVIDERS.xai?.baseUrl ?? "https://api.x.ai/v1",
};

function franksStore(): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      "xai:default": { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: now + HOUR },
      "xai:api-key": { type: "api_key", provider: "xai", key: "xai-test" }, // secret-scan-ok: inert fixture
    },
    order: { xai: ["xai:default", "xai:api-key"] },
    accountPlace: { "xai:api-key": "not_routable" },
    arcUse: { "xai:default": { allowed: false, by: "operator", at: new Date(now - HOUR).toISOString() } },
  } as AuthProfileStore;
}

describe("the endpoint's account walk and an only-when-picked key (T-1207)", () => {
  it("hands out no account of the provider: the key is never the off sign-in's fallback", async () => {
    auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => ({
      apiKey: `key-${params.profileId ?? "env"}`, // secret-scan-ok: test fixture
      profileId: params.profileId,
      source: params.profileId ? `profile:${params.profileId}` : "env",
      mode: "api-key",
    }));
    const walk = createAccountWalk({
      provider: "xai",
      model: XAI_ROW as never,
      store: franksStore(),
      modelId: "grok-4.7",
    });
    const seen: Array<string | undefined> = [];
    for (;;) {
      const account = await walk.next();
      if (!account) {
        break;
      }
      seen.push(account.profileId);
    }
    expect(seen).not.toContain("xai:api-key");
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "xai:api-key" }),
    );
  });
});
