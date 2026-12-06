import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";

// T-1206, path 2: when the walk hands out no account, its "ladder" re-resolves a provider-level key and returns it with
// no account id, so the strict forwarders send it to the provider's own host. If that resolution lands on a router
// account (or the router connection), the key is the router's client key and must not go out direct: the walk ends.

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));

vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: auth.resolveApiKeyForProvider,
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => ({ version: 1, profiles: {} }) }));

const ROUTER_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: inert test fixture
const DIRECT_KEY = "direct-anthropic-key-fixture-0001"; // secret-scan-ok: inert test fixture
const A5 = "anthropic:via:cliproxy:a5";

const CLAUDE_ROW = { provider: "anthropic", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl };

/** The only Anthropic account is a router account; its router connection holds the same client key. */
function routerOnlyStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: ROUTER_KEY,
      },
      [A5]: {
        type: "api_key",
        provider: "anthropic",
        key: ROUTER_KEY,
        accountKind: "subscription",
        servedModels: [],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5",
          ref: "auth-idx-005",
          label: "CLIProxyAPI",
        },
      },
    },
  } as unknown as AuthProfileStore;
}

/** The walk's own per-account resolution never serves here; the ladder call (no profileId) resolves `ladder`. */
function ladderResolves(ladder: { apiKey: string; profileId?: string; source: string; mode: string }): void {
  auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => {
    if (params.profileId) {
      throw new Error("per-account resolution is not part of this test");
    }
    return ladder;
  });
}

async function walkWithRouterSkipped() {
  const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
  const walk = createAccountWalk({
    provider: "anthropic",
    model: CLAUDE_ROW,
    store: routerOnlyStore(),
    agentDir: "/test/agent",
    modelId: "claude-opus-5-5",
    api: "anthropic-messages",
  });
  // The router is unreachable for this request, so the walk skips its account.
  walk.skipRouterConnection?.("cliproxy:default");
  return walk;
}

function ladderWasCalled(): void {
  expect(auth.resolveApiKeyForProvider).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "anthropic", routableFor: "chat" }),
  );
  expect(auth.resolveApiKeyForProvider).toHaveBeenCalledWith(
    expect.not.objectContaining({ profileId: expect.anything() }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the account walk's ladder never hands out a router's key (T-1206)", () => {
  it("ends the walk when the ladder resolves a router account", async () => {
    ladderResolves({ apiKey: ROUTER_KEY, profileId: A5, source: `profile:${A5}`, mode: "api-key" });
    const walk = await walkWithRouterSkipped();

    const handedOut = await walk.next();

    ladderWasCalled();
    expect(handedOut).toBeUndefined();
    expect(walk.attempts()).toBe(0);
  });

  it("ends the walk when the ladder resolves the router connection itself", async () => {
    ladderResolves({
      apiKey: ROUTER_KEY,
      profileId: "cliproxy:default",
      source: "profile:cliproxy:default",
      mode: "api-key",
    });
    const walk = await walkWithRouterSkipped();

    const handedOut = await walk.next();

    ladderWasCalled();
    expect(handedOut).toBeUndefined();
  });

  it("still hands out a direct account the ladder resolves", async () => {
    ladderResolves({
      apiKey: DIRECT_KEY,
      profileId: "anthropic:default",
      source: "profile:anthropic:default",
      mode: "api-key",
    });
    const walk = await walkWithRouterSkipped();

    const handedOut = await walk.next();

    ladderWasCalled();
    expect(handedOut?.apiKey).toBe(DIRECT_KEY);
    expect(handedOut?.profileId).toBeUndefined();
    expect(handedOut?.virtualTransport).toBeUndefined();
  });

  it("still hands out an environment key the ladder resolves", async () => {
    ladderResolves({ apiKey: DIRECT_KEY, source: "env: ANTHROPIC_API_KEY", mode: "api-key" });
    const walk = await walkWithRouterSkipped();

    const handedOut = await walk.next();

    expect(handedOut?.apiKey).toBe(DIRECT_KEY);
    expect(handedOut?.profileId).toBeUndefined();
  });
});
