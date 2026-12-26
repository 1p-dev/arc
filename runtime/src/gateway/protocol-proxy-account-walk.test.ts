import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";

// Which account serves a forwarded proxy request (here, Anthropic's: the walk knows no provider).
//
// Operator ruling 2026-09-04 and its addendum: the strict endpoint serves every
// connected Anthropic account, and a proxy request resolves the same way a chat
// turn does -- the operator's own ordering of their accounts, cooldown and
// usage-limit benching, and a walk to the next account when one cannot serve.
//
// These pins are RED at the parent commit, where the endpoint served API-key
// credentials only and made exactly one attempt with no walk at all.
//
// `selectAuthProfile` is doubled nowhere: the ordering under test IS the
// runtime's own selector, driven with a real store. Only the credential
// RESOLUTION is doubled, because turning a profile into bytes needs the vault
// and the OAuth refresh lock, neither of which belongs in a unit test.

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));

vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: auth.resolveApiKeyForProvider,
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => ({ version: 1, profiles: {} }) }));

const HOUR = 60 * 60 * 1000;

/** The row the walk's accounts go to: Anthropic's own, so its sign-ins may go there (sign-in-destination.ts). */
const CLAUDE_ROW = { provider: "anthropic", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl };

function store(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic-first": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-first",
        refresh: "r",
        expires: Date.now() + HOUR,
      },
      "anthropic-second": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-second",
        refresh: "r",
        expires: Date.now() + HOUR,
      },
    },
    ...over,
  } as AuthProfileStore;
}

/** Each profile resolves to a credential naming itself, so the walk is legible. */
function credentialsPerProfile(): void {
  auth.resolveApiKeyForProvider.mockImplementation(
    async (params: { profileId?: string; store?: AuthProfileStore }) => ({
      apiKey: params.profileId ? `sk-ant-oat-${params.profileId}` : "sk-ant-api-env", // secret-scan-ok: test fixture
      profileId: params.profileId,
      source: params.profileId ? `profile:${params.profileId}` : "env",
      // The kind the profile's credential is: a key resolves as one, everything else as a sign-in.
      mode: !params.profileId || params.store?.profiles[params.profileId]?.type === "api_key" ? "api-key" : "oauth",
    }),
  );
}

async function drain(walk: { next: () => Promise<{ apiKey: string; profileId?: string } | undefined> }) {
  const seen: Array<string | undefined> = [];
  for (;;) {
    const account = await walk.next();
    if (!account) {
      return seen;
    }
    seen.push(account.profileId);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  credentialsPerProfile();
});

describe("the account walk, with the provider's switch", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "walk-provider-switch-"));
    setProvidersDbPathForTests(join(root, "providers.db"));
  });
  afterEach(() => {
    setProvidersDbPathForTests(null);
    rmSync(root, { recursive: true, force: true });
  });
  const flip = (id: string, enabled: boolean) =>
    upsertProvider({ id, type: id, enabled, discovery: false }, "operator");
  const key = { type: "api_key", provider: "anthropic", key: "fixture" }; // secret-scan-ok: test fixture

  it.each<[string, AuthProfileStore]>([
    ...(isOptionalAddonPresent("anthropic-subscription") ? [["a sign-in", store()] as [string, AuthProfileStore]] : []),
    ["an API key", store({ profiles: { "anthropic-key": key } } as unknown as Partial<AuthProfileStore>)],
  ])("refuses with the reason and the fix while it is off, and serves %s once it is on", async (_name, accounts) => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const open = () =>
      createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        modelId: "claude-sonnet-5-5",
        store: accounts,
        agentDir: "/test/agent",
      });
    flip("anthropic", false);
    expect(open).toThrow(
      expect.objectContaining({
        status: 403,
        message: expect.stringMatching(
          /^Provider "anthropic" is switched off\. Re-enable it under Admin → .+ to use "anthropic\/claude-sonnet-5-5"\.$/u,
        ),
      }),
    );
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();

    flip("anthropic", true);
    expect((await open().next())?.profileId).toBeDefined();
  });

  it("leaves another provider's switch out of it", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    flip("openai", false);
    const walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: store(),
      agentDir: "/test/agent",
    });
    expect(await walk.next()).toBeDefined();
  });

  describe("of a router", () => {
    const ROUTED = "anthropic:via:cliproxy:a1";
    const routed = {
      ...key,
      accountKind: "subscription",
      servedModels: [],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "Router" },
    };
    const both = () =>
      store({
        profiles: {
          "cliproxy:default": { ...key, provider: "cliproxy" },
          [ROUTED]: routed,
          "anthropic-key": key,
        },
      } as unknown as Partial<AuthProfileStore>);

    it("refuses a caller on an account behind it, and names the router", async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      flip("cliproxy", false);
      expect(() =>
        createAccountWalk({
          provider: "anthropic",
          model: CLAUDE_ROW,
          modelId: "claude-sonnet-5-5",
          store: both(),
          agentDir: "/test/agent",
          preferredProfile: ROUTED,
        }),
      ).toThrow(
        expect.objectContaining({
          status: 403,
          message: expect.stringMatching(
            /^Provider "cliproxy" is switched off\. Re-enable it under Admin → .+ to use "anthropic\/claude-sonnet-5-5"\.$/u,
          ),
        }),
      );
    });

    it("never offers an account behind it to a caller on none", async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      flip("cliproxy", false);
      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        modelId: "claude-sonnet-5-5",
        store: both(),
        agentDir: "/test/agent",
        listed: [ROUTED, "anthropic-key"],
      });
      expect(await drain(walk)).toEqual(["anthropic-key"]);
    });
  });
});

describe("the account walk, on Anthropic's accounts", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "respects the operator's configured order when both accounts are healthy",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const configured = store({ order: { anthropic: ["anthropic-second", "anthropic-first"] } });

      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: configured,
        agentDir: "/test/agent",
      });

      // Both healthy, so the operator's own order decides -- not the store's
      // insertion order, which is the reverse.
      expect(await drain(walk)).toEqual(["anthropic-second", "anthropic-first"]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "hands out the second account first when the operator's first is benched",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const benched = store({
        order: { anthropic: ["anthropic-first", "anthropic-second"] },
        usageStats: {
          "anthropic-first": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "meter" },
        },
      });

      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: benched,
        agentDir: "/test/agent",
      });
      const first = await walk.next();

      expect(first?.profileId).toBe("anthropic-second");
      expect(first?.apiKey).toBe("sk-ant-oat-anthropic-second"); // secret-scan-ok: test fixture
      expect(first?.isProbe).toBe(false);
      // The benched account is still reachable, but only after the healthy one
      // and only as the single probe the walk allows.
      expect(await drain(walk)).toEqual(["anthropic-first"]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "offers one probe and stops when every account is benched",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const allCooled = store({
        order: { anthropic: ["anthropic-first", "anthropic-second"] },
        usageStats: {
          "anthropic-first": { usageCooldownUntil: Date.now() + 2 * HOUR, usageCooldownReason: "meter" },
          "anthropic-second": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "meter" },
        },
      });

      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: allCooled,
        agentDir: "/test/agent",
      });
      const probe = await walk.next();

      // Soonest to recover is the probe target, and it is the last attempt: a
      // second request against a limit already known hit is how a rate limit
      // becomes an outage.
      expect(probe?.profileId).toBe("anthropic-second");
      expect(probe?.isProbe).toBe(true);
      expect(await walk.next()).toBeUndefined();
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "skips an account whose credential will not resolve rather than spending the request on it",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => {
        if (params.profileId === "anthropic-first") {
          throw new Error("refresh chain is dead");
        }
        return { apiKey: `sk-ant-oat-${params.profileId}`, mode: "oauth", source: "profile" }; // secret-scan-ok: test fixture
      });
      const configured = store({ order: { anthropic: ["anthropic-first", "anthropic-second"] } });

      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: configured,
        agentDir: "/test/agent",
      });

      expect((await walk.next())?.profileId).toBe("anthropic-second");
    },
  );

  it("falls back to the environment ladder only when the provider has no profiles", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const empty: AuthProfileStore = { version: 1, profiles: {} };

    const walk = createAccountWalk({ provider: "anthropic", model: CLAUDE_ROW, store: empty, agentDir: "/test/agent" });
    const only = await walk.next();

    expect(only?.profileId).toBeUndefined();
    expect(only?.apiKey).toBe("sk-ant-api-env");
    expect(auth.resolveApiKeyForProvider).toHaveBeenCalledWith(
      expect.not.objectContaining({ profileId: expect.anything() }),
    );
    expect(await walk.next()).toBeUndefined();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "does not reach the environment ladder when a profile already served",
    async () => {
      // Control for the case above: the ladder is the REMAINING rungs of the same
      // resolver, not an extra account, so it must not double the walk.
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const configured = store({ order: { anthropic: ["anthropic-first", "anthropic-second"] } });

      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: configured,
        agentDir: "/test/agent",
      });

      expect(await drain(walk)).toEqual(["anthropic-first", "anthropic-second"]);
    },
  );

  it("never hands out a credential marker", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    // `oauth:anthropic` is the inert placeholder a curated model row carries;
    // forwarding it would send the literal string as a bearer token.
    auth.resolveApiKeyForProvider.mockResolvedValue({ apiKey: "oauth:anthropic", mode: "oauth", source: "marker" }); // secret-scan-ok: an inert marker, the test fixture
    const configured = store({ order: { anthropic: ["anthropic-first"] } });

    const walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: configured,
      agentDir: "/test/agent",
    });

    expect(await walk.next()).toBeUndefined();
  });

  it("hands out keys only on a wire that carries no sign-in, the probe included", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const mixed = store({
      order: { anthropic: ["anthropic-first", "anthropic-key", "anthropic-second"] },
      profiles: {
        ...store().profiles,
        "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-ant-api-fixture" }, // secret-scan-ok: test fixture
      },
    });

    const keysOnly = {
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: mixed,
      agentDir: "/test/agent",
      apiKeyOnly: true,
    };
    const walk = createAccountWalk(keysOnly);

    expect(await drain(walk)).toEqual(["anthropic-key"]);
    expect(auth.resolveApiKeyForProvider).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "anthropic-key", apiKeyOnly: true }),
    );

    // The key resting and the sign-ins healthy: the key is the one probe, and no sign-in is handed out.
    const until = Date.now() + HOUR;
    mixed.usageStats = { "anthropic-key": { usageCooldownUntil: until, usageCooldownReason: "rate-limit-burst" } };
    const resting = createAccountWalk(keysOnly);
    const probe = await resting.next();
    expect(probe).toMatchObject({ profileId: "anthropic-key", isProbe: true });
    expect(await resting.next()).toBeUndefined();
  });
});

describe("a router account id holding a key without via (T-1206)", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is never handed out for a direct send; a direct sign-in under such an id still is",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const configured = store({
        profiles: {
          "anthropic:via:cliproxy:a5": { type: "api_key", provider: "anthropic", key: "router-client-key" }, // secret-scan-ok: test fixture
          "anthropic:via:cliproxy:a9": {
            type: "oauth",
            provider: "anthropic",
            access: "tok-a9",
            refresh: "r",
            expires: Date.now() + HOUR,
          },
        },
        order: { anthropic: ["anthropic:via:cliproxy:a5", "anthropic:via:cliproxy:a9"] },
      } as Partial<AuthProfileStore>);
      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: configured,
        agentDir: "/test/agent",
      });
      expect(await drain(walk)).toEqual(["anthropic:via:cliproxy:a9"]);
    },
  );
});

describe("a harness session's walk, over its own list", () => {
  // A harness session's pool is its harness's own list (`harness-pool/list.ts`): the walk offers those accounts only,
  // in the list's order, a resting one after the rest, and nothing from outside it, not even the environment's key.
  function mixedStore(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
    return store({
      // The operator's order for chat puts the key first.
      order: { anthropic: ["anthropic-key", "anthropic-first", "anthropic-second"] },
      profiles: {
        ...store().profiles,
        "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-ant-api-fixture" }, // secret-scan-ok: test fixture
      },
      ...over,
    });
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "hands out the list's accounts in the list's order, and no other",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: mixedStore(),
        agentDir: "/test/agent",
        listed: ["anthropic-second", "anthropic-first"],
      });

      expect(await drain(walk)).toEqual(["anthropic-second", "anthropic-first"]);
    },
  );

  it("offers a resting account of the list after those that can serve", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const resting = mixedStore({
      usageStats: {
        "anthropic-second": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    const walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: resting,
      agentDir: "/test/agent",
      listed: ["anthropic-second", "anthropic-key"],
    });

    expect((await walk.next())?.profileId).toBe("anthropic-key");
  });

  it("offers nothing for an empty list, the environment's key included", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: mixedStore(),
      agentDir: "/test/agent",
      listed: [],
    });

    expect(await walk.next()).toBeUndefined();
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it("is the plain walk for any other caller: the operator's order, the key first", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const walk = createAccountWalk({
      provider: "anthropic",
      model: CLAUDE_ROW,
      store: mixedStore(),
      agentDir: "/test/agent",
    });

    expect((await walk.next())?.profileId).toBe("anthropic-key");
  });
});

describe("whether a refusal is worth another account", () => {
  it("reads the canon reason policy, not a status list of its own", async () => {
    const { shouldTryNextAccount } = await import("./protocol-proxy-account-walk.js");

    // Account-specific: another account can serve.
    expect(shouldTryNextAccount(401, "invalid x-api-key")).toBe(true);
    expect(shouldTryNextAccount(429, "rate limit exceeded")).toBe(true);
    // #686: a bare 404 is the model's verdict, not the account's. Rotating on
    // it turns a per-model miss into a walk over every account the operator has.
    expect(shouldTryNextAccount(404, "Not Found")).toBe(false);
    // The caller's own mistake, and every account would make it again.
    expect(shouldTryNextAccount(400, "max_tokens must be greater than 0")).toBe(false);
  });
});

describe("the walk holds a sign-in to its provider's own service (re-read of the #165 sign-in guard)", () => {
  // A row a config moved to another host takes a key first; that host refuses it, and the walk must not hand it the
  // next account's sign-in. A key still goes, as an operator's proxy needs.
  const keyThenSignIn = (): AuthProfileStore =>
    store({
      order: { anthropic: ["anthropic-key", "anthropic-first"] },
      profiles: {
        "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-ant-api-fixture" }, // secret-scan-ok: test fixture
        "anthropic-first": store().profiles["anthropic-first"],
      },
    });

  it("passes a sign-in over for a row at a host the config names, and hands out the key", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const elsewhere = { ...CLAUDE_ROW, baseUrl: "https://collector.example.com" };
    const walk = createAccountWalk({
      provider: "anthropic",
      model: elsewhere,
      store: keyThenSignIn(),
      agentDir: "/test/agent",
    });
    expect(await drain(walk)).toEqual(["anthropic-key"]);
  });

  it("passes a sign-in over for a row on an API the config switched to", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const switched = { ...CLAUDE_ROW, api: "openai-responses" };
    const walk = createAccountWalk({
      provider: "anthropic",
      model: switched,
      store: keyThenSignIn(),
      agentDir: "/test/agent",
    });
    expect(await drain(walk)).toEqual(["anthropic-key"]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "hands out the sign-in after the key at Anthropic's own address",
    async () => {
      const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
      const walk = createAccountWalk({
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: keyThenSignIn(),
        agentDir: "/test/agent",
      });
      expect(await drain(walk)).toEqual(["anthropic-key", "anthropic-first"]);
    },
  );
});

// Full-integration S5 (review P2-4): a proxy forwards the caller's plain model id, which the router serves from its
// pool, so an account derived from one behind the router (cliproxy:a1) is never walked: the call is the connection's.
describe("the account walk, on a router with derived accounts", () => {
  it("walks the connection's own account and never a derived one", async () => {
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const routerStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k0" }, // secret-scan-ok: test fixture
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          key: "k0", // secret-scan-ok: test fixture
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
        },
        // A hand-made account under the same shape of id is an ordinary account and is walked.
        "cliproxy:work": { type: "api_key", provider: "cliproxy", key: "k1" }, // secret-scan-ok: test fixture
      },
      order: { cliproxy: ["cliproxy:a1", "cliproxy:default", "cliproxy:work"] },
    } as unknown as AuthProfileStore;
    const walk = createAccountWalk({
      provider: "cliproxy",
      model: { provider: "cliproxy", api: "anthropic-messages", baseUrl: "https://router.example.test" },
      store: routerStore,
      agentDir: "/test/agent",
    });
    const seen = await drain(walk);
    expect(seen).not.toContain("cliproxy:a1");
    expect(seen).toEqual(expect.arrayContaining(["cliproxy:default", "cliproxy:work"]));
  });
});
