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

// A session on a routing profile (lane W) falls along it on a translating route: when no account in its list can serve
// the asked model's provider now, the request is served on the profile's next model whose provider one can. Only along
// its own profile's order, never to a provider outside it, and never past one step.
describe("a harness's key on a translating route, on a routing profile", () => {
  const gpt = (): ProtocolProxyModel => ({
    id: "openai-codex/gpt-6.2-sol",
    model: {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      api: "openai-codex-responses",
    } as Model<"openai-codex-responses">,
    apiKey: "resolved-gpt", // secret-scan-ok -- a test fixture
    stream: vi.fn() as never,
  });
  const hold = async (keyId: string, chain: string[]) => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId,
      sessionKey: `agent:robin:acp:${keyId}`,
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: { main: "gpt-6.2-sol", provider: "openai-codex", profile: "mixed", served: [], chain },
      },
    });
  };
  // Claude Code's list holds the Claude sign-in only: no account serves openai-codex.
  const openPool = (provider: string) => pool(provider === "anthropic" ? ["anthropic:work"] : []);

  it("moves to the profile's next model whose provider an account in the list can serve", async () => {
    await hold("ak_fall", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    const out = await servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_fall", openPool, resolveModel });
    expect(resolveModel).toHaveBeenCalledWith("anthropic/claude-sonnet-5-5");
    expect(out).toMatchObject({ id: "anthropic/claude-sonnet-5-5", profileId: "anthropic:work" });
  });

  it("is refused as before when no later model of its profile can be served, or there is none", async () => {
    await hold("ak_none", ["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6-luna"]);
    const resolveModel = vi.fn(async (ref: string) => ({ ...gpt(), id: ref }));
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_none", openPool, resolveModel }),
    ).rejects.toMatchObject({ status: 503 });
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("does not move a key with no profile, nor without a resolver", async () => {
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_no_profile", openPool, resolveModel }),
    ).rejects.toMatchObject({ status: 503 });
    await hold("ak_no_resolver", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_no_resolver", openPool }),
    ).rejects.toMatchObject({
      status: 503,
    });
    expect(resolveModel).not.toHaveBeenCalled();
  });
});

// Review of lane W, finding 3: with `wait` the session stays on its own account until its reset, so it never moves
// along its profile; and an account awaiting the operator's OK is in no pool, so the move passes over its provider.
describe("a harness's key on a routing profile, at a limit, by its option", () => {
  const gptModel = (): ProtocolProxyModel => ({
    id: "openai-codex/gpt-6.2-sol",
    model: {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      api: "openai-codex-responses",
    } as Model<"openai-codex-responses">,
    apiKey: "resolved-gpt", // secret-scan-ok -- a test fixture
    stream: vi.fn() as never,
  });
  const bind = async (keyId: string, chain: string[]) => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId,
      sessionKey: `agent:robin:acp:${keyId}`,
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: { main: "gpt-6.2-sol", provider: "openai-codex", profile: "mixed", served: [], chain },
      },
    });
  };

  it("does not move in wait mode, and answers as the list does", async () => {
    await bind("ak_wait", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    const waiting = (provider: string): HarnessPool => ({
      ...pool(provider === "anthropic" ? ["anthropic:work"] : []),
      onLimit: "wait",
    });
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    await expect(
      servedFromHarnessList({ resolved: gptModel(), apiKeyId: "ak_wait", openPool: waiting, resolveModel }),
    ).rejects.toMatchObject({ status: 503 });
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("passes over a provider whose only account awaits the operator's OK, to the next that can serve", async () => {
    await bind("ak_needs_ok", ["openai-codex/gpt-6.2-sol", "openrouter/z-ai/glm-5", "anthropic/claude-sonnet-5-5"]);
    // OpenRouter's key is listed but needs the operator's OK, so its pool offers no account (`usableListedAccounts`).
    const openPool = (provider: string) => pool(provider === "anthropic" ? ["anthropic:work"] : []);
    const resolveModel = vi.fn(async (ref: string) =>
      ref.startsWith("anthropic/")
        ? { ...resolved("anthropic:work"), id: ref }
        : {
            ...gptModel(),
            id: ref,
            model: {
              provider: "openrouter",
              id: "z-ai/glm-5",
              api: "openai-completions",
            } as Model<"openai-completions">,
          },
    );
    const out = await servedFromHarnessList({ resolved: gptModel(), apiKeyId: "ak_needs_ok", openPool, resolveModel });
    expect(resolveModel.mock.calls.map(([ref]) => ref)).toEqual([
      "openrouter/z-ai/glm-5",
      "anthropic/claude-sonnet-5-5",
    ]);
    expect(out).toMatchObject({ id: "anthropic/claude-sonnet-5-5", profileId: "anthropic:work" });
  });
});
