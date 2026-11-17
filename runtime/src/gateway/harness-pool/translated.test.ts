import type { Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import type { HarnessPool } from "./pool.js";

// A harness's key on a route that translates its request (chat completions, a Responses request for a provider with no
// forward, /proxy/anthropic-any) is served from its harness's own list too: never an account outside it, the
// environment's key or a key that bills included. Any other key is served as it resolved.

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));
vi.mock("../../agents/model-auth.js", () => ({ resolveApiKeyForProvider: auth.resolveApiKeyForProvider }));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));

const { servedFromHarnessList } = await import("./translated.js");

const HOUR = 60 * 60 * 1000;
const store = {
  version: 1,
  profiles: {
    "anthropic:work": { type: "oauth", provider: "anthropic", access: "t", refresh: "r", expires: Date.now() + HOUR },
    "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok: a test fixture
  },
} as unknown as AuthProfileStore;

function resolved(profileId?: string): ProtocolProxyModel {
  return {
    id: "anthropic/claude-sonnet-5-5",
    model: { provider: "anthropic", id: "claude-sonnet-5-5", api: "anthropic-messages" } as Model<"anthropic-messages">,
    apiKey: `resolved-${profileId ?? "env"}`, // secret-scan-ok -- a test fixture
    ...(profileId ? { profileId } : {}),
    stream: vi.fn() as never,
  };
}

function pool(listed: string[] | undefined): HarnessPool {
  return {
    caller: listed ? { keyId: "ak_seat", sessionKey: "agent:claude:acp:1", harness: "claude" } : undefined,
    onLimit: "fallover",
    walkOptions: { probeStatedRest: false, ...(listed ? { listed } : {}) },
    store,
    limitMet: () => undefined,
    accountRefused: () => {},
    served: async () => {},
    limitAtEnd: () => undefined,
    announce: async () => {},
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => ({
    apiKey: `walk-${params.profileId}`, // secret-scan-ok -- a test fixture
    profileId: params.profileId,
  }));
});

describe("a harness's key on a translating route", () => {
  it("is served by the account its model resolved to when the list holds it", async () => {
    const out = await servedFromHarnessList({
      resolved: resolved("anthropic:work"),
      apiKeyId: "ak_seat",
      pool: pool(["anthropic:work"]),
    });
    expect(out.apiKey).toBe("resolved-anthropic:work");
  });

  it("is served from the list, not by a key that bills outside it that the chat order put first", async () => {
    const out = await servedFromHarnessList({
      resolved: resolved("anthropic:key"),
      apiKeyId: "ak_seat",
      pool: pool(["anthropic:work"]),
    });
    expect(out).toMatchObject({ apiKey: "walk-anthropic:work", profileId: "anthropic:work" }); // secret-scan-ok -- a test fixture
  });

  it("is refused, and nothing is called, when the list holds no account for the provider", async () => {
    await expect(
      servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_seat", pool: pool([]) }),
    ).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it("leaves any other key as it resolved, the environment's key included", async () => {
    const out = await servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_plain", pool: pool(undefined) });
    expect(out.apiKey).toBe("resolved-env");
  });
});
