import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";

// Proof for #14 that pi's own `auth.oauth.refresh` is unreachable for every
// provider whose refresh the runtime owns. Each provider joins
// RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS in the commit that moves it, and this
// suite then covers it on the three routes into pi's flow: the refresh
// dispatcher, the native provider loader, and pi's own model registry.

const pi = vi.hoisted(() => ({
  refreshPiOAuthCredential: vi.fn(async (provider: string) => {
    throw new Error(`pi's refresh was reached for ${provider}`);
  }),
}));
const guardLog = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("./pi-native-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-native-providers.js")>()),
  refreshPiOAuthCredential: pi.refreshPiOAuthCredential, // secret-scan-ok: test mock binding
}));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) =>
      name === "agents/pi-oauth-refresh-guard"
        ? { ...actual.createSubsystemLogger(name), warn: guardLog.warn }
        : actual.createSubsystemLogger(name),
  };
});

const { discoverModels, AuthProfilesCredentialStore } = await import("./pi-model-discovery.js");
const { loadPiNativeOAuthProvider, loadPiNativeRuntimeProviders } = await import("./pi-native-providers.js");
const { exchangeProviderOAuthCredential } = await import("./provider-oauth-refresh.js");
const { PI_OAUTH_REFRESH_REFUSED_EVENT, PiOAuthRefreshRefusedError, RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS } =
  await import("./pi-oauth-refresh-guard.js");
const { resolveSignInPluginScopeForCapability } = await import("../plugins/providers.js");

const originalFetch = globalThis.fetch;
const fetchSpy = vi.fn<typeof fetch>();

/**
 * One body every runtime handler accepts: an RFC 6749 grant, a Copilot token
 * and a Radius discovery document at once, so a provider added to the guarded
 * list is exercised here without a per-provider fixture.
 */
function acceptAnyHandler(): Response {
  return Response.json({
    access_token: "fresh-access",
    refresh_token: "fresh-refresh",
    expires_in: 3600,
    token: "fresh-access",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    tokenEndpoint: "https://radius.pi.dev/v1/oauth/token",
    clientId: "radius-client",
  });
}

function expiredCredential(provider: string): ResolvedOAuthCredential {
  return {
    type: "oauth",
    provider,
    access: "old-access",
    refresh: "old-refresh",
    expires: Date.now() - 60_000,
    accountId: "stored-account",
    metadata: { concurrentFact: "must-not-be-returned" },
  };
}

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current !== undefined && chain.length < 8; ) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.fetch = fetchSpy;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe.each(RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS)("%s OAuth refresh is runtime-owned (#14)", (provider) => {
  it.skipIf(provider === "anthropic" && !isOptionalAddonPresent("anthropic-subscription"))(
    "dispatches to the runtime's own exchange and never reaches pi",
    async () => {
      fetchSpy.mockImplementation(async () => acceptAnyHandler());

      const input = expiredCredential(provider);
      const refreshed = await exchangeProviderOAuthCredential({ credential: input });

      // OpenRouter's key needs no exchange and makes no request; every other
      // handler answers from the stubbed endpoint. Every handler returns only the
      // new token fields (never spreading pre-exchange metadata) so the locked
      // store merge preserves concurrent metadata updates.
      if (provider === "openrouter") {
        expect(refreshed).toEqual({ access: input.access, refresh: input.refresh, expires: input.expires });
        expect(fetchSpy).not.toHaveBeenCalled();
      } else {
        expect(refreshed.access).toBe("fresh-access");
        expect(refreshed).not.toHaveProperty("metadata");
        expect(fetchSpy).toHaveBeenCalled();
      }
      expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled(); // secret-scan-ok: mock assertion
    },
  );

  it.skipIf(provider === "anthropic" && !isOptionalAddonPresent("anthropic-subscription"))(
    "is backed by either the core radius fallback or a bundled plugin refreshOAuth manifest entry",
    () => {
      if (provider === "radius") {
        return;
      }
      const scope = resolveSignInPluginScopeForCapability({ provider, capability: "refreshOAuth" });
      expect(scope?.bundledIds.length, `missing bundled refreshOAuth manifest entry for ${provider}`).toBeGreaterThan(
        0,
      );
    },
  );

  it("refuses pi's own refresh on the provider object the loader hands out", async () => {
    const loaded = await loadPiNativeOAuthProvider(provider);
    const oauth = loaded?.auth.oauth;
    // Login stays pi's; only refresh is refused.
    expect(oauth).toHaveProperty("login", expect.any(Function));

    await expect(oauth!.refresh({ ...expiredCredential(provider), type: "oauth" })).rejects.toBeInstanceOf(
      PiOAuthRefreshRefusedError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(guardLog.warn).toHaveBeenCalledOnce();
    expect(guardLog.warn).toHaveBeenCalledWith(expect.any(String), {
      evt: PI_OAUTH_REFRESH_REFUSED_EVENT,
      provider,
    });
  });
});

describe("pi's model registry", () => {
  let agentDir: string | undefined;

  afterEach(() => {
    if (agentDir) {
      fs.rmSync(agentDir, { recursive: true, force: true });
      agentDir = undefined;
    }
  });

  it("cannot refresh any expired OAuth credential it finds in its store, xAI's included", async () => {
    // Models.getAuth refreshes an expired stored OAuth credential through the
    // provider object it was given; compaction asks for auth exactly this way.
    // xAI's refresh belongs to the xai plugin, but an in-memory rotation here
    // would strand its stored token just the same.
    const owned = (await loadPiNativeRuntimeProviders())
      .filter((provider) => provider.auth.oauth !== undefined)
      .map((provider) => provider.id);
    expect(owned).toEqual(expect.arrayContaining(["anthropic", "openai-codex", "xai"]));

    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-oauth-refresh-guard-"));
    const store = new AuthProfilesCredentialStore(
      Object.fromEntries(
        owned.map((id) => [
          id,
          { type: "oauth" as const, access: "old-access", refresh: "old-refresh", expires: Date.now() - 60_000 },
        ]),
      ),
    );
    const registry = await discoverModels(store, agentDir, { refreshProviderDiscovery: false });

    for (const id of owned) {
      const error = await registry.modelRuntime.getAuth(id).catch((cause: unknown) => cause);
      expect(causeChain(error).some((cause) => cause instanceof PiOAuthRefreshRefusedError)).toBe(true);
      // The spent-token hazard: pi must not have rotated what it holds either.
      await expect(store.read(id)).resolves.toMatchObject({ refresh: "old-refresh" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("cannot refresh through a Radius provider it builds from models.json", async () => {
    // pi builds these through ModelRuntime's radiusProviderFactory
    // (configureRadiusProviders); its default keeps pi's own refresh.
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-oauth-refresh-guard-radius-"));
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({ providers: { "team-radius": { baseUrl: "https://radius.example/v1", oauth: "radius" } } }),
    );
    const store = new AuthProfilesCredentialStore({
      "team-radius": { type: "oauth", access: "old-access", refresh: "old-refresh", expires: Date.now() - 60_000 },
    });
    const registry = await discoverModels(store, agentDir, { refreshProviderDiscovery: false });

    const error = await registry.modelRuntime.getAuth("team-radius").catch((cause: unknown) => cause);

    expect(causeChain(error).some((cause) => cause instanceof PiOAuthRefreshRefusedError)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(store.read("team-radius")).resolves.toMatchObject({ refresh: "old-refresh" });
  });
});
