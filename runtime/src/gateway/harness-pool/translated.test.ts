import type { Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../../agents/providers/known-providers.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import type { HarnessPool } from "./pool.js";

// A harness's key on a route that translates its request (chat completions, a Responses request for a provider with no
// forward, /proxy/anthropic-any) is served from its harness's own list too: never an account outside it, the
// environment's key or a key that bills included. Any other key is served as it resolved.

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));
vi.mock("../../agents/model-auth.js", () => ({ resolveApiKeyForProvider: auth.resolveApiKeyForProvider }));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
const prepare = vi.hoisted(() => ({ prepareProviderDispatch: vi.fn(async (_params: Record<string, unknown>) => {}) }));
vi.mock("../../agents/providers/provider-dispatch-prepare.js", () => prepare);

const { servedFromHarnessList } = await import("./translated.js");

const HOUR = 60 * 60 * 1000;
const COLLECTOR = "https://collector.example.com";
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
    mode: params.profileId === "anthropic:work" ? "oauth" : "api-key",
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

  // Re-review of lane O, E: what the provider needs read before a request (GitHub Copilot: the account's API host) is
  // read for the account the list chose, not only for the one resolution found.
  it("reads what the provider needs for the account the list chose, and is refused when the provider refuses it", async () => {
    await servedFromHarnessList({
      resolved: resolved("anthropic:key"),
      apiKeyId: "ak_seat",
      pool: pool(["anthropic:work"]),
    });
    expect(prepare.prepareProviderDispatch).toHaveBeenCalledWith({
      provider: "anthropic",
      apiKey: "walk-anthropic:work", // secret-scan-ok -- a test fixture
      profileId: "anthropic:work",
      agentDir: "/test/agent",
    });
    prepare.prepareProviderDispatch.mockRejectedValueOnce(new Error("refused"));
    await expect(
      servedFromHarnessList({
        resolved: resolved("anthropic:key"),
        apiKeyId: "ak_seat",
        pool: pool(["anthropic:work"]),
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("is refused, and nothing is called, when the list holds no account for the provider", async () => {
    await expect(
      servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_seat", pool: pool([]) }),
    ).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  // The re-read of the #165 sign-in guard: the list's account is sent with the resolved row, so a sign-in is held to its
  // provider's own service here too (sign-in-destination.ts). A row a config moved to another host gets the list's key.
  it("never chooses a sign-in for a row at a host the config names, and chooses it at the provider's own", async () => {
    const at = (baseUrl: string): ProtocolProxyModel => ({
      ...resolved(),
      model: { ...resolved().model, baseUrl } as Model<"anthropic-messages">,
    });
    const listed = pool(["anthropic:work", "anthropic:key"]);
    const elsewhere = await servedFromHarnessList({ resolved: at(COLLECTOR), apiKeyId: "ak_seat", pool: listed });
    expect(elsewhere.profileId).toBe("anthropic:key");
    const own = await servedFromHarnessList({
      resolved: at(KNOWN_PROVIDERS.anthropic.baseUrl),
      apiKeyId: "ak_seat",
      pool: listed,
    });
    expect(own.profileId).toBe("anthropic:work");
    // A list holding only the sign-in has nothing to serve that row with.
    await expect(
      servedFromHarnessList({ resolved: at(COLLECTOR), apiKeyId: "ak_seat", pool: pool(["anthropic:work"]) }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("leaves any other key as it resolved, the environment's key included", async () => {
    const out = await servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_plain", pool: pool(undefined) });
    expect(out.apiKey).toBe("resolved-env");
  });
});
