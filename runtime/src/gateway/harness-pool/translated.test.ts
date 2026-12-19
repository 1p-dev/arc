import type { Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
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

// The OpenAI plugin through vitest's own import, not the plugin loader: whether an openai-codex row carries its sign-in
// is that plugin's answer (carriesSignIn), and the loader would jiti-transpile the runtime's source graph behind it to
// give it. That was 67 s of the profile-move test's 67 s on cmt (48 s of it jiti), past the 120 s timeout on a busy
// runner (test/helpers/bundled-provider-plugins.ts). No other plugin is loaded here.
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([openaiPlugin, openaiCodexPlugin]);

const { servedFromHarnessList } = await import("./translated.js");

const HOUR = 60 * 60 * 1000;
const COLLECTOR = "https://collector.example.com";
const store = {
  version: 1,
  profiles: {
    "anthropic:work": { type: "oauth", provider: "anthropic", access: "t", refresh: "r", expires: Date.now() + HOUR },
    "anthropic:alt": { type: "oauth", provider: "anthropic", access: "t2", refresh: "r2", expires: Date.now() + HOUR },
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
    mode: params.profileId === "anthropic:work" || params.profileId === "anthropic:alt" ? "oauth" : "api-key",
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

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is served from the list, not by a key that bills outside it that the chat order put first",
    async () => {
      const out = await servedFromHarnessList({
        resolved: resolved("anthropic:key"),
        apiKeyId: "ak_seat",
        pool: pool(["anthropic:work"]),
      });
      expect(out).toMatchObject({ apiKey: "walk-anthropic:work", profileId: "anthropic:work" }); // secret-scan-ok -- a test fixture
    },
  );

  // Re-review of lane O, E: what the provider needs read before a request (GitHub Copilot: the account's API host) is
  // read for the account the list chose, not only for the one resolution found.
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "reads what the provider needs for the account the list chose, and is refused when the provider refuses it",
    async () => {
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
    },
  );

  it("is refused, and nothing is called, when the list holds no account for the provider", async () => {
    await expect(
      servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_seat", pool: pool([]) }),
    ).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  // The re-read of the #165 sign-in guard: the list's account is sent with the resolved row, so a sign-in is held to its
  // provider's own service here too (sign-in-destination.ts). A row a config moved to another host gets the list's key.
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "never chooses a sign-in for a row at a host the config names, and chooses it at the provider's own",
    async () => {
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
    },
  );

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

describe("a harness's key on a translating route holds its session pin (T-cfaebc89adb2)", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "prefers the pool's pinned account over a different listed account that model resolution picked",
    async () => {
      const pinnedPool: HarnessPool = {
        ...pool(["anthropic:work", "anthropic:alt"]),
        walkOptions: {
          probeStatedRest: false,
          listed: ["anthropic:work", "anthropic:alt"],
          preferredProfile: "anthropic:alt",
        },
      };
      const onPool = vi.fn();
      const out = await servedFromHarnessList({
        resolved: resolved("anthropic:work"),
        apiKeyId: "ak_seat",
        pool: pinnedPool,
        onPool,
      });
      expect(out).toMatchObject({ apiKey: "walk-anthropic:alt", profileId: "anthropic:alt" }); // secret-scan-ok -- a test fixture
      expect(prepare.prepareProviderDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "anthropic", profileId: "anthropic:alt" }),
      );
      expect(onPool).toHaveBeenCalledWith(pinnedPool);
    },
  );

  it("refuses in wait mode when the restricted pinned account is resting on a stated limit, even if another listed account resolved", async () => {
    const restingStore = {
      ...store,
      usageStats: {
        "anthropic:alt": {
          usageCooldownUntil: Date.now() + HOUR,
          usageCooldownReason: "5h-limit",
        },
      },
    } as unknown as AuthProfileStore;
    const waitPool: HarnessPool = {
      ...pool(["anthropic:work", "anthropic:alt"]),
      onLimit: "wait",
      store: restingStore,
      walkOptions: {
        probeStatedRest: false,
        listed: ["anthropic:work", "anthropic:alt"],
        preferredProfile: "anthropic:alt",
        restrictTo: "anthropic:alt",
      },
    };
    await expect(
      servedFromHarnessList({
        resolved: resolved("anthropic:work"),
        apiKeyId: "ak_seat",
        pool: waitPool,
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "falls over to another listed account when the pin is resting in fallover mode",
    async () => {
      const restingStore = {
        ...store,
        usageStats: {
          "anthropic:alt": {
            usageCooldownUntil: Date.now() + HOUR,
            usageCooldownReason: "5h-limit",
          },
        },
      } as unknown as AuthProfileStore;
      const falloverPool: HarnessPool = {
        ...pool(["anthropic:work", "anthropic:alt"]),
        store: restingStore,
        walkOptions: {
          probeStatedRest: false,
          listed: ["anthropic:work", "anthropic:alt"],
          preferredProfile: "anthropic:alt",
        },
      };
      const onPool = vi.fn();
      const out = await servedFromHarnessList({
        resolved: resolved("anthropic:alt"),
        apiKeyId: "ak_seat",
        pool: falloverPool,
        onPool,
      });
      expect(out).toMatchObject({ apiKey: "walk-anthropic:work", profileId: "anthropic:work" }); // secret-scan-ok -- a test fixture
      expect(onPool).toHaveBeenCalledWith(falloverPool);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "never picks an account dropped from listed (agent-use switch off), even if preferredProfile and resolved both name it",
    async () => {
      // Models the #499 agent-use filter: `anthropic:alt` is off for agent turns so `listed` only holds `anthropic:work`.
      const filteredPool: HarnessPool = {
        ...pool(["anthropic:work"]),
        walkOptions: {
          probeStatedRest: false,
          listed: ["anthropic:work"],
          preferredProfile: "anthropic:alt",
        },
      };
      const out = await servedFromHarnessList({
        resolved: resolved("anthropic:alt"),
        apiKeyId: "ak_seat",
        pool: filteredPool,
      });
      expect(out).toMatchObject({ apiKey: "walk-anthropic:work", profileId: "anthropic:work" }); // secret-scan-ok -- a test fixture

      // When every listed account is off for agent turns (`listed: []`), even a pin on `anthropic:alt` refuses.
      const emptyPool: HarnessPool = {
        ...pool([]),
        walkOptions: {
          probeStatedRest: false,
          listed: [],
          preferredProfile: "anthropic:alt",
        },
      };
      await expect(
        servedFromHarnessList({
          resolved: resolved("anthropic:alt"),
          apiKeyId: "ak_seat",
          pool: emptyPool,
        }),
      ).rejects.toMatchObject({ status: 503 });
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "reports the fallback provider's pool to onPool when nextInProfile moves providers",
    async () => {
      const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
      holdHarnessSessionKey({
        keyId: "ak_fall_pool",
        sessionKey: "agent:robin:acp:ak_fall_pool",
        harness: "claude",
        access: {
          token: "t",
          endpoints: {},
          models: {
            main: "gpt-6.2-sol",
            provider: "openai-codex",
            profile: "mixed",
            served: [],
            chain: ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
          },
        },
      });
      const codexPool = pool([]);
      const anthropicPool: HarnessPool = {
        ...pool(["anthropic:work", "anthropic:alt"]),
        walkOptions: {
          probeStatedRest: false,
          listed: ["anthropic:work", "anthropic:alt"],
          preferredProfile: "anthropic:alt",
        },
      };
      const onPool = vi.fn();
      const out = await servedFromHarnessList({
        resolved: {
          id: "openai-codex/gpt-6.2-sol",
          model: {
            provider: "openai-codex",
            id: "gpt-6.2-sol",
            api: "openai-codex-responses",
          } as Model<"openai-codex-responses">,
          apiKey: "resolved-gpt", // secret-scan-ok -- a test fixture
          stream: vi.fn() as never,
        },
        apiKeyId: "ak_fall_pool",
        openPool: (provider) => (provider === "anthropic" ? anthropicPool : codexPool),
        resolveModel: async (ref) => ({ ...resolved("anthropic:work"), id: ref }),
        onPool,
      });
      expect(out).toMatchObject({ id: "anthropic/claude-sonnet-5-5", profileId: "anthropic:alt" });
      expect(onPool).toHaveBeenCalledTimes(1);
      expect(onPool).toHaveBeenCalledWith(anthropicPool);
    },
  );
});

describe("bound Account Pool payer fence on translated routes (Astra P1)", () => {
  it("refuses a missing/deleted non-default bound pool even when placement returned no pin and resolved.profileId is in listed", async () => {
    const missingPool: HarnessPool = {
      ...pool(["anthropic:work"]),
      walkOptions: {
        probeStatedRest: false,
        listed: ["anthropic:work"],
        poolId: "deleted-client-pool",
      },
    };
    const onPool = vi.fn();
    await expect(
      servedFromHarnessList({
        resolved: resolved("anthropic:work"),
        apiKeyId: "ak_seat",
        pool: missingPool,
        onPool,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
    expect(onPool).not.toHaveBeenCalled();
  });

  it("never bypasses a bound pool when listed is absent and placement produced no pin", async () => {
    const missingPoolNoListed: HarnessPool = {
      ...pool(undefined),
      caller: { keyId: "ak_seat", sessionKey: "agent:claude:acp:1", harness: "claude" },
      walkOptions: {
        probeStatedRest: false,
        poolId: "deleted-client-pool",
      },
    };
    await expect(
      servedFromHarnessList({
        resolved: resolved("anthropic:work"),
        apiKeyId: "ak_seat",
        pool: missingPoolNoListed,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "enforces bound named-pool membership and order even when placement returned no pin",
    async () => {
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { writeAccountPool } = await import("../../agents/routing/pools-store.js");
      const { closeRoutingStore } = await import("../../agents/routing/store.js");
      const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
      const stateDir = mkdtempSync(join(tmpdir(), "p3-1-translated-pool-"));
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      closeRoutingStore();
      try {
        writeAccountPool({
          id: "client-x",
          name: "Client X",
          isDefault: false,
          accountOrder: ["anthropic:alt"],
          strategy: { kind: "inherit" },
        });
        // Even if a stale legacy `listed` still contained `anthropic:work` and placement returned no pin,
        // the bound pool `client-x` excludes `anthropic:work` and dispatches `anthropic:alt`.
        const boundPool: HarnessPool = {
          ...pool(["anthropic:work", "anthropic:alt"]),
          walkOptions: {
            probeStatedRest: false,
            listed: ["anthropic:work", "anthropic:alt"],
            poolId: "client-x",
          },
        };
        const out = await servedFromHarnessList({
          resolved: resolved("anthropic:work"),
          apiKeyId: "ak_seat",
          pool: boundPool,
        });
        expect(out).toMatchObject({ apiKey: "walk-anthropic:alt", profileId: "anthropic:alt" }); // secret-scan-ok -- a test fixture
      } finally {
        closeRoutingStore();
        if (prevStateDir === undefined) {
          delete process.env.PLAYER_ONE_STATE_DIR;
        } else {
          process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
        }
        rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );
});
