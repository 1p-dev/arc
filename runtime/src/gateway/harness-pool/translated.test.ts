import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../../agents/providers/known-providers.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import {
  type VirtualAccountAdapter,
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { CHAT_PAYER_UNREAD } from "../../canon/account-pools-unreadable.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import type { HarnessPool } from "./pool.js";

// A harness's key on a route that translates its request (chat completions, a Responses request for a provider with no
// forward, /proxy/anthropic-any) is served from its harness's own list too: never an account outside it, the
// environment's key or a key that bills included. Any other key is served as it resolved.

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));
vi.mock("../../agents/model-auth.js", () => ({ resolveApiKeyForProvider: auth.resolveApiKeyForProvider }));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
// The session's row, with no turn held: what the operator started is inside (`key-turn-context.ts`).
const session = vi.hoisted(() => ({ origin: "operator" }));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: () => session.origin,
}));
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

// One router's extension isn't installed (`fixture-gone`); every other answer is the real one.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../canon/provider-extension-installed.js")>();
  return {
    ...real,
    providerExtensionInstalledState: (...args: Parameters<typeof real.providerExtensionInstalledState>) =>
      args[0] === "fixture-gone" ? "not_installed" : real.providerExtensionInstalledState(...args),
    isProviderExtensionInstalled: (...args: Parameters<typeof real.isProviderExtensionInstalled>) =>
      args[0] !== "fixture-gone" && real.isProviderExtensionInstalled(...args),
  };
});

const { servedFromHarnessList } = await import("./translated.js");
const { LeftAccountStop } = await import("./yes-elsewhere.js");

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
  session.origin = "operator";
  auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => ({
    apiKey: `walk-${params.profileId}`, // secret-scan-ok -- a test fixture
    profileId: params.profileId,
    mode: params.profileId === "anthropic:work" || params.profileId === "anthropic:alt" ? "oauth" : "api-key",
  }));
});

describe("a translating route, with the provider's switch", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "translated-provider-switch-"));
    setProvidersDbPathForTests(join(root, "providers.db"));
  });
  afterEach(() => {
    setProvidersDbPathForTests(null);
    rmSync(root, { recursive: true, force: true });
  });
  const flip = (enabled: boolean) =>
    upsertProvider({ id: "anthropic", type: "anthropic", enabled, discovery: false }, "operator");

  it.each([
    ["a harness's key on a sign-in", "ak_seat", ["anthropic:work"], "anthropic:work"],
    ["a harness's key on an API key", "ak_seat", ["anthropic:key"], "anthropic:key"],
    ["any other key", "ak_plain", undefined, "anthropic:key"],
  ])("refuses %s while it is off, tries no other model, and serves it once on", async (_name, id, listed, profile) => {
    const resolveModel = vi.fn();
    const ask = () =>
      servedFromHarnessList({ resolved: resolved(profile), apiKeyId: id, pool: pool(listed), resolveModel });
    flip(false);
    await expect(ask()).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(
        /^Provider "anthropic" is switched off\. Re-enable it under Admin → .+ to use "anthropic\/claude-sonnet-5-5"\.$/u,
      ),
    });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
    if (listed) {
      session.origin = "direct";
      await expect(ask()).rejects.toMatchObject({
        status: 403,
        message: "This chat can't be answered right now. Please contact the person who runs it.",
      });
    }

    flip(true);
    expect((await ask()).profileId).toBe(profile);
  });

  it("refuses a harness whose every account is behind a switched-off router, naming the router", async () => {
    const via = "anthropic:via:cliproxy:a1";
    const routed = {
      version: 1,
      profiles: {
        [via]: {
          type: "api_key",
          provider: "anthropic",
          key: "fixture", // secret-scan-ok: test fixture
          accountKind: "subscription",
          servedModels: [],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "Router",
          },
        },
      },
    } as unknown as AuthProfileStore;
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
    await expect(
      servedFromHarnessList({ resolved: resolved(via), apiKeyId: "ak_seat", pool: { ...pool([via]), store: routed } }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Provider "cliproxy" is switched off.') });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });
});

describe("a harness's key when no account can serve", () => {
  const ask = async (harness: string, poolId?: string, noAccountWhy?: string) => {
    const listed = pool([]);
    return await servedFromHarnessList({
      resolved: resolved(),
      apiKeyId: "ak_seat",
      pool: {
        ...listed,
        caller: { keyId: "ak_seat", sessionKey: "agent:main:acp:1", harness },
        ...(noAccountWhy ? { noAccountWhy } : {}),
        walkOptions: { ...listed.walkOptions, ...(poolId ? { poolId } : {}) },
      },
    }).then(
      () => "served",
      (error: { status?: number; message: string }) => `${error.status} ${error.message}`,
    );
  };

  it("sends a person to the account pool that pays for the chat", async () => {
    const said =
      "503 No account in this chat's account pool can serve Claude models now. Check that pool on Admin, Accounts & Pools, or";
    expect(await ask("claude", "studio")).toBe(`${said} choose another model.`);
    expect(await ask("copilot", "studio")).toBe(`${said} start a new chat on another model.`);
  });

  it("says what couldn't be read, and sends nobody to a pool, when it isn't known what pays", async () => {
    expect(await ask("claude", "__unreadable__", CHAT_PAYER_UNREAD)).toBe(`503 ${CHAT_PAYER_UNREAD}`);
  });

  it("sends a person to their assistant where the harness's own list pays", async () => {
    const said =
      "503 No account in this harness's list can serve Claude models now. Ask your main assistant to add one that can, or";
    expect(await ask("claude")).toBe(`${said} choose another model.`);
    expect(await ask("copilot")).toBe(`${said} start a new chat on another model.`);
  });

  const ENTRY = { model: "anthropic/claude-sonnet-5-5", profileId: "anthropic:work" };
  const stopOf = async (facts: Partial<HarnessPool>, cfg?: PlayerOneConfig) =>
    await servedFromHarnessList({
      resolved: resolved(),
      apiKeyId: "ak_seat",
      pool: { ...pool([]), ...facts },
      ...(cfg ? { cfg } : {}),
    }).then(
      () => "served",
      (error: { status?: number; message: string }) => `${error.status} ${error.message}`,
    );

  it("gives the pool's own reason before one about a single account, with the status kept", async () => {
    const noAccountWhy = "The pool is gone.";
    expect(await stopOf({ noAccountWhy, keptForPick: true })).toBe(`503 ${noAccountWhy}`);
    expect(await stopOf({ noAccountWhy, onlyAccount: "anthropic:work" })).toBe(`503 ${noAccountWhy}`);
    expect(await stopOf({ noAccountWhy, namedEntry: ENTRY })).toBe(`403 ${noAccountWhy}`);
  });

  it.each([
    ["anthropic", 400],
    ["openai", 404],
  ] as const)(
    "answers on the %s wire with a status its app doesn't send again, unless waiting helps",
    async (wire, status) => {
      const statusOf = async (of: HarnessPool) =>
        await servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_seat", pool: of, wire }).then(
          () => 200,
          (error: { status?: number }) => error.status,
        );
      expect(await statusOf(pool([]))).toBe(status);
      auth.resolveApiKeyForProvider.mockRejectedValue(new Error("no key"));
      const usageStats = { "anthropic:key": { cooldownUntil: Date.now() + HOUR } };
      expect(await statusOf({ ...pool(["anthropic:key"]), store: { ...store, usageStats } })).toBe(503);
    },
  );

  it("tells of a model that waits for the operator's yes to anyone inside, and to nobody outside", async () => {
    const waits = "ollama/x runs on Ollama Cloud, where it can add to your bill, and waits for the operator's yes.";
    const modelWaits = async () => waits;
    const sandboxed = { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig;
    expect(await stopOf({ modelWaits })).toBe(`403 ${waits}`);
    expect(await stopOf({ modelWaits }, sandboxed)).toBe(`403 ${waits}`);
    session.origin = "direct";
    expect(await stopOf({ modelWaits })).toBe(
      "403 This chat can't be answered right now. Please contact the person who runs it.",
    );
  });

  it("puts a stop met while the pool opens in the reader's words too, with its status kept", async () => {
    const openPool = (): HarnessPool => {
      throw new LeftAccountStop("Turn Chat on on Admin, Accounts.");
    };
    const { caller } = pool([]);
    const ask = async () =>
      await servedFromHarnessList({
        resolved: resolved(),
        apiKeyId: "ak_seat",
        openPool,
        ...(caller ? { caller } : {}),
      });
    await expect(ask()).rejects.toMatchObject({ status: 403, message: "Turn Chat on on Admin, Accounts." });
    session.origin = "direct";
    await expect(ask()).rejects.toMatchObject({
      status: 403,
      message: "This chat can't be answered right now. Please contact the person who runs it.",
    });
  });

  it.each([
    { who: "someone from outside", origin: "direct", cfg: undefined },
    {
      who: "a sandboxed session with no turn held",
      origin: "operator",
      cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig,
    },
  ])("tells $who no account, pool or page, whatever the reason", async ({ origin, cfg }) => {
    session.origin = origin;
    const mayPass = "This chat can't be answered right now. Try again later.";
    const stays = "This chat can't be answered right now. Please contact the person who runs it.";
    const inPool = { walkOptions: { probeStatedRest: false, listed: [], poolId: "studio" } };
    for (const facts of [
      {},
      inPool,
      { listOf: "antigravity" },
      { keptForPick: true as const },
      { noAccountWhy: 'Chat is switched off for account pool "Studio".' },
      { onlyAccount: "anthropic:work" },
    ]) {
      expect(await stopOf(facts, cfg)).toBe(`503 ${mayPass}`);
    }
    expect(await stopOf({ namedEntry: ENTRY }, cfg)).toBe(`403 ${stays}`);
    expect(await stopOf({ leftAccountStop: "Turn Chat on on Admin, Accounts." }, cfg)).toBe(`403 ${stays}`);
  });
});

describe("a harness's key on a translating route", () => {
  describe("in a chat held to one account that can't serve", () => {
    const HELD = "anthropic:work";
    const ROUTED = "anthropic:via:fixture-router:a1";
    const announce = vi.fn(async () => {});
    const routed = (router: string) => ({
      type: "api_key",
      provider: "anthropic",
      key: "k", // secret-scan-ok: a test fixture
      servedModels: ["claude-sonnet-5-5"],
      servedKinds: ["chat"],
      via: { adapter: router.split(":")[0], connectionProfileId: router, prefix: "a1", ref: "a1", label: "Router" },
    });
    /** Asks with `held` as the chat's one account; none gives a key, so the request ends without an account. */
    const ask = async (held: string, facts: Record<string, unknown> = {}, router = "fixture-router:down") => {
      auth.resolveApiKeyForProvider.mockRejectedValue(new Error("no key"));
      const of = { ...store, profiles: { ...store.profiles, [ROUTED]: routed(router) }, ...facts };
      return await servedFromHarnessList({
        resolved: resolved(),
        apiKeyId: "ak_seat",
        pool: { ...pool([held]), onlyAccount: held, store: of as unknown as AuthProfileStore, announce },
      }).then(
        () => "served",
        (error: { status?: number; message: string }) => `${error.status} ${error.message}`,
      );
    };
    const failed = { [HELD]: { cooldownUntil: Date.now() + HOUR } };
    const noSignIn = {
      [HELD]: { modelCooldowns: { "claude-sonnet-5-5": { until: Date.now() + HOUR, reason: "auth_unavailable" } } },
    };

    beforeEach(() => {
      registerVirtualAccountAdapter({
        id: "fixture-router",
        connectionHealth: (router: string) =>
          router === "fixture-router:down" ? { healthy: false, until: Date.now() + 20_000 } : { healthy: true },
      } as unknown as VirtualAccountAdapter);
    });
    afterEach(() => clearVirtualAccountAdaptersForTests());

    it.each([
      { what: "rests after a failure", held: HELD, facts: { usageStats: failed } },
      { what: "was refused for the model by its router", held: HELD, facts: { usageStats: noSignIn } },
      { what: "is behind a router out of reach", held: ROUTED, facts: {} },
    ])("says to try again in a moment when it $what, and names no limit", async ({ held, facts }) => {
      const said = await ask(held, facts);

      expect(said).toContain("503 This chat stays on one");
      expect(said).toContain("Try again in a moment");
      expect(announce).not.toHaveBeenCalled();
    });

    it.each([
      { what: "only another account's router is out of reach", facts: {} },
      {
        what: "it is switched off, resting or not",
        facts: { usageStats: failed, operatorDisabled: { [HELD]: { setAt: 1 } } },
      },
    ])("doesn't say so when $what", async ({ facts }) => {
      const said = await ask(HELD, facts);

      expect(said).toContain("503 This chat stays on one");
      expect(said).not.toContain("Try again in a moment");
    });

    it("doesn't say so when its router's extension isn't installed", async () => {
      const said = await ask(ROUTED, {}, "fixture-gone:default");

      expect(said).toContain("503 This chat stays on one");
      expect(said).not.toContain("Try again in a moment");
    });
  });

  it("is served by the account its model resolved to when the list holds it", async () => {
    const out = await servedFromHarnessList({
      resolved: resolved("anthropic:work"),
      apiKeyId: "ak_seat",
      pool: pool(["anthropic:work"]),
    });
    expect(out.apiKey).toBe("resolved-anthropic:work");
  });

  it("is never served by an account that is turned off, though its model resolved to it", async () => {
    const OFF = "anthropic:key";
    const ON = "anthropic:key-2";
    const of = {
      ...store,
      profiles: {
        ...store.profiles,
        [ON]: { type: "api_key", provider: "anthropic", key: "sk-test-2" }, // secret-scan-ok: a test fixture
      },
      operatorDisabled: { [OFF]: { setAt: 1 } },
    } as unknown as AuthProfileStore;
    const ask = (listed: string[]) =>
      servedFromHarnessList({
        resolved: resolved(OFF),
        apiKeyId: "ak_seat",
        pool: { ...pool(listed), store: of },
      });

    await expect(ask([OFF])).rejects.toMatchObject({ status: 503 });
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
    expect((await ask([OFF, ON])).profileId).toBe(ON);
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

  it("says that the account left is used only when picked, when that is why none serves", async () => {
    await expect(
      servedFromHarnessList({ resolved: resolved(), apiKeyId: "ak_seat", pool: { ...pool([]), keptForPick: true } }),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("One could, but it's used only when picked."),
    });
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

  // A model set on the running chat was chosen by itself: the order its session started with is not that model's.
  it.each([
    ["set to another provider's model", "openrouter/z-ai/glm-5", false],
    ["set to another model of the same provider", "openai-codex/gpt-6-luna", false],
    ["set back to the model it started on", "openai-codex/gpt-6.2-sol", true],
    ["set back to it by its bare name", "gpt-6.2-sol", true],
    ["set to it with a level", "openai-codex/gpt-6.2-sol[high]", true],
  ])("of a chat %s", async (_label, setModel, moves) => {
    await hold("ak_set", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    const provider = setModel.includes("/") ? setModel.slice(0, setModel.indexOf("/")) : "openai-codex";
    const id = setModel.slice(setModel.indexOf("/") + 1).replace("[high]", "");
    const asked = { ...gpt(), id: `${provider}/${id}`, model: { ...gpt().model, provider, id } } as ProtocolProxyModel;
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    const caller = { keyId: "ak_set", sessionKey: "agent:claude:acp:1", harness: "claude", setModel };
    const served = servedFromHarnessList({ resolved: asked, apiKeyId: "ak_set", caller, openPool, resolveModel });
    if (moves) {
      expect(await served).toMatchObject({ id: "anthropic/claude-sonnet-5-5", profileId: "anthropic:work" });
    } else {
      await expect(served).rejects.toMatchObject({ status: 503 });
      expect(resolveModel).not.toHaveBeenCalled();
    }
  });

  it("stops, asking no later model, when the chat's account no longer pays and no other in its list serves", async () => {
    await hold("ak_left", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    const leftOpen = (provider: string) =>
      provider === "openai-codex"
        ? { ...pool([]), leftAccountStop: "allowed for another coding app only" }
        : openPool(provider);
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_left", openPool: leftOpen, resolveModel }),
    ).rejects.toMatchObject({ status: 403, message: "allowed for another coding app only" });
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("stops at a later model whose account no longer pays, asking none after it", async () => {
    await hold("ak_later", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "openai/gpt-6.2"]);
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved(), id: ref }));
    const later = (provider: string) =>
      provider === "anthropic" ? { ...pool([]), leftAccountStop: "allowed for another coding app only" } : pool([]);
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_later", openPool: later, resolveModel }),
    ).rejects.toMatchObject({ status: 403, message: "allowed for another coding app only" });
    expect(resolveModel.mock.calls).toEqual([["anthropic/claude-sonnet-5-5"]]);
  });

  it("stops there too while the accounts left wait for the operator's yes, and says that they were asked", async () => {
    await hold("ak_later_waits", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "openai/gpt-6.2"]);
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved(), id: ref }));
    const modelWaits = vi.fn(async () => "The operator was asked on a card.");
    const later = (provider: string) =>
      provider === "anthropic"
        ? { ...pool([]), leftAccountStop: "allowed for another coding app only", modelWaits }
        : pool([]);
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_later_waits", openPool: later, resolveModel }),
    ).rejects.toMatchObject({ status: 403, message: "The operator was asked on a card." });
    expect(modelWaits).toHaveBeenCalledWith(true);
    expect(resolveModel.mock.calls).toEqual([["anthropic/claude-sonnet-5-5"]]);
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

describe("a harness's key on a translating route, on a routing entry that names an account", () => {
  const entry = { model: "openai-codex/gpt-6.2-sol", profileId: "openai-codex:work" };
  const gpt = (): ProtocolProxyModel => ({
    id: entry.model,
    model: {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      api: "openai-codex-responses",
    } as Model<"openai-codex-responses">,
    apiKey: "resolved-gpt", // secret-scan-ok -- a test fixture
    stream: vi.fn() as never,
  });
  const bind = async (
    keyId: string,
    chain: string[],
    entryAccounts?: readonly { model: string; profileId?: string }[],
  ) => {
    const { holdHarnessSessionKey } = await import("../../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId,
      sessionKey: `agent:robin:acp:${keyId}`,
      harness: "claude",
      access: {
        token: "t",
        endpoints: {},
        models: {
          main: "gpt-6.2-sol",
          provider: "openai-codex",
          profile: "mixed",
          served: [],
          chain,
          ...(entryAccounts ? { entryAccounts } : {}),
        },
      },
    });
  };
  const resolveModel = () => vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));

  it("stops, naming the entry, when that account can't be used, and tries no later model", async () => {
    await bind("ak_entry_stop", [entry.model, "anthropic/claude-sonnet-5-5"]);
    const next = resolveModel();
    const openPool = (provider: string): HarnessPool =>
      provider === "anthropic" ? pool(["anthropic:work"]) : { ...pool([]), namedEntry: entry };
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_entry_stop", openPool, resolveModel: next }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining(`The routing entry for ${entry.model}`) });
    expect(next).not.toHaveBeenCalled();
  });

  it("goes on to the next model at that account's limit, and tells the chat once it serves", async () => {
    await bind("ak_entry_limit", [entry.model, "anthropic/claude-sonnet-5-5"]);
    const movedToModel = vi.fn();
    const openPool = (provider: string): HarnessPool =>
      provider === "anthropic"
        ? pool(["anthropic:work"])
        : { ...pool([]), namedEntry: entry, entryAtLimit: () => true, movedToModel };
    let chosen: HarnessPool | undefined;
    const out = await servedFromHarnessList({
      resolved: gpt(),
      apiKeyId: "ak_entry_limit",
      openPool,
      resolveModel: resolveModel(),
      onPool: (serving) => {
        chosen = serving;
      },
    });
    expect(out).toMatchObject({ id: "anthropic/claude-sonnet-5-5", profileId: "anthropic:work" });
    expect(movedToModel).not.toHaveBeenCalled();
    await chosen?.served("anthropic:work");
    expect(movedToModel).toHaveBeenCalledWith("anthropic:work", "anthropic/claude-sonnet-5-5");
  });

  it("stops at a later entry that names an account when not even its model can be read, unless that is a limit", async () => {
    const later = { model: "openrouter/z-ai/glm-5", profileId: "openrouter:work" };
    const chain = [entry.model, later.model, "anthropic/claude-sonnet-5-5"];
    const run = async (keyId: string, limited: boolean) => {
      await bind(keyId, chain, [entry, later, { model: "anthropic/claude-sonnet-5-5" }]);
      return servedFromHarnessList({
        resolved: gpt(),
        apiKeyId: keyId,
        openPool: (provider) =>
          provider === "anthropic"
            ? pool(["anthropic:work"])
            : { ...pool([]), namedEntry: entry, entryAtLimit: () => provider === "openai-codex" || limited },
        resolveModel: async (ref) => {
          if (ref === later.model) {
            throw new Error("404");
          }
          return { ...resolved("anthropic:work"), id: ref };
        },
      });
    };
    await expect(run("ak_unread_stop", false)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining(`The routing entry for ${later.model}`),
    });
    expect(await run("ak_unread_limit", true)).toMatchObject({ id: "anthropic/claude-sonnet-5-5" });
  });

  it("stops at a later entry whose named account is used only when picked", async () => {
    const later = { model: "openrouter/z-ai/glm-5", profileId: "openrouter:work" };
    await bind("ak_later_kept", [entry.model, later.model, "anthropic/claude-sonnet-5-5"], [entry, later]);
    const openPool = (provider: string): HarnessPool => {
      if (provider === "anthropic") {
        return pool(["anthropic:work"]);
      }
      return provider === "openrouter"
        ? { ...pool([]), namedEntry: later, keptForPick: true }
        : { ...pool([]), namedEntry: entry, entryAtLimit: () => true };
    };
    const next = vi.fn(async (ref: string) => ({
      ...gpt(),
      id: ref,
      model: { provider: "openrouter", id: "z-ai/glm-5", api: "openai-completions" } as Model<"openai-completions">,
    }));
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_later_kept", openPool, resolveModel: next }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining(`The routing entry for ${later.model}`) });
    expect(next.mock.calls.map(([ref]) => ref)).toEqual([later.model]);
  });

  it("goes by the entry it moves to, when an earlier entry of that provider names another account", async () => {
    const luna = { model: "openai-codex/gpt-6-luna", profileId: "openai-codex:other" };
    const sonnet = "anthropic/claude-sonnet-5-5";
    await bind("ak_three", [entry.model, sonnet, luna.model], [entry, { model: sonnet }, luna]);
    const openPool = vi.fn(
      (provider: string, _modelId?: string): HarnessPool =>
        provider === "anthropic" ? pool([]) : { ...pool([]), namedEntry: luna },
    );
    await expect(
      servedFromHarnessList({
        resolved: resolved(),
        apiKeyId: "ak_three",
        openPool,
        resolveModel: async (ref) => ({ ...gpt(), id: ref, model: { ...gpt().model, id: "gpt-6-luna" } }),
      }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining(`The routing entry for ${luna.model}`) });
    expect(openPool).toHaveBeenCalledWith("openai-codex", "gpt-6-luna");
    const { entriesOfKey } = await import("./session-serving.js");
    expect(entriesOfKey("ak_three", "openai-codex", "gpt-6-luna")).toEqual([luna]);
  });

  it("asks the same provider again for a later entry that names an account, and not for one that names none", async () => {
    const luna = "openai-codex/gpt-6-luna";
    const asked = async (keyId: string, profileId?: string) => {
      const chain = [entry.model, luna, "anthropic/claude-sonnet-5-5"];
      await bind(keyId, chain, [entry, { model: luna, ...(profileId ? { profileId } : {}) }]);
      const refs: string[] = [];
      const serving = servedFromHarnessList({
        resolved: gpt(),
        apiKeyId: keyId,
        openPool: (provider, modelId) =>
          provider === "anthropic"
            ? pool(["anthropic:work"])
            : { ...pool([]), namedEntry: entry, entryAtLimit: () => modelId === "gpt-6.2-sol" },
        resolveModel: async (ref) => {
          refs.push(ref);
          return ref === luna
            ? { ...gpt(), id: ref, model: { ...gpt().model, id: "gpt-6-luna" } }
            : { ...resolved("anthropic:work"), id: ref };
        },
      }).catch((error: unknown) => error);
      return { refs, out: await serving };
    };
    const named = await asked("ak_same_named", "openai-codex:other");
    expect(named.refs).toEqual([luna]);
    expect(named.out).toMatchObject({ status: 403 });
    const unnamed = await asked("ak_same_unnamed");
    expect(unnamed.refs).toEqual(["anthropic/claude-sonnet-5-5"]);
  });

  it("stops at a later entry whose own named account can't be used, and passes to none after it", async () => {
    const later = { model: "openrouter/z-ai/glm-5", profileId: "openrouter:work" };
    await bind("ak_entry_later", [entry.model, later.model, "anthropic/claude-sonnet-5-5"]);
    const openPool = (provider: string): HarnessPool => {
      if (provider === "anthropic") {
        return pool(["anthropic:work"]);
      }
      return provider === "openrouter"
        ? { ...pool([]), namedEntry: later }
        : { ...pool([]), namedEntry: entry, entryAtLimit: () => true };
    };
    const next = vi.fn(async (ref: string) => ({
      ...gpt(),
      id: ref,
      model: { provider: "openrouter", id: "z-ai/glm-5", api: "openai-completions" } as Model<"openai-completions">,
    }));
    await expect(
      servedFromHarnessList({ resolved: gpt(), apiKeyId: "ak_entry_later", openPool, resolveModel: next }),
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining(`The routing entry for ${later.model}`) });
    expect(next.mock.calls.map(([ref]) => ref)).toEqual([later.model]);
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

  it.each([
    ["was named with an account", { caller: { named: { provider: "openai-codex", id: "gpt-6.2-sol" } } }],
    ["holds a person's pick", { keepsModel: true as const }],
  ])("does not move a chat whose model %s", async (_label, kept) => {
    await bind("ak_kept", ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
    const openPool = (provider: string): HarnessPool => {
      const plain = pool(provider === "anthropic" ? ["anthropic:work"] : []);
      const caller = plain.caller && "caller" in kept ? { ...plain.caller, ...kept.caller } : plain.caller;
      return { ...plain, ...("keepsModel" in kept ? { keepsModel: kept.keepsModel } : {}), caller };
    };
    const resolveModel = vi.fn(async (ref: string) => ({ ...resolved("anthropic:work"), id: ref }));
    await expect(
      servedFromHarnessList({ resolved: gptModel(), apiKeyId: "ak_kept", openPool, resolveModel }),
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
