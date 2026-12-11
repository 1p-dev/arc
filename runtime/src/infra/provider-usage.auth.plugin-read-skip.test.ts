import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageProviderId } from "./provider-usage.types.js";

// Use in Arc 03 row 5, through a third-party usage plugin on the unscoped path: the key and token helpers Arc hands
// the plugin never give it an account that is off in Arc, and still give it the next account Arc may read.

const spies = vi.hoisted(() => ({
  usageAuthWithPlugin: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  resolveApiKeyForProfile: vi.fn(async (params: { profileId: string }) => ({
    apiKey: `fixture-token-${params.profileId}`, // secret-scan-ok: inert fixture
    provider: "custom-usage-provider",
  })),
}));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: spies.usageAuthWithPlugin,
}));

vi.mock("../agents/auth-profiles/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/oauth.js")>()),
  resolveApiKeyForProfile: spies.resolveApiKeyForProfile,
}));

const { clearRuntimeAuthProfileStoreSnapshots, replaceRuntimeAuthProfileStoreSnapshots } =
  await import("../agents/auth-profiles.js");
const { resolveAuthStorePath } = await import("../agents/auth-profiles/paths.js");
const { resolveProviderAuths } = await import("./provider-usage.auth.js");

const PROVIDER = "custom-usage-provider" as UsageProviderId;
const OFF = `${PROVIDER}:off`;
const ON = `${PROVIDER}:on`;
const AT = "2026-12-06T23:00:00.000Z";

type Helpers = {
  resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
  resolveApiKey: (options?: { providerIds?: string[] }) => Promise<string | undefined>;
  resolveOAuthToken: () => Promise<{ token: string; accountId?: string } | null>;
};

/** The store as the snapshot and on disk: the use switches are read from disk over the snapshot. */
function useStore(store: Record<string, unknown>): void {
  replaceRuntimeAuthProfileStoreSnapshots([{ store: store as never }]);
  const file = resolveAuthStorePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(store));
}

/** Runs the plugin's usage-auth hook once and returns what Arc's helpers handed it. */
async function whatThePluginGets(): Promise<{ key?: string; refKey?: string; oauth: unknown }> {
  const got: { key?: string; refKey?: string; oauth: unknown } = { oauth: undefined };
  spies.usageAuthWithPlugin.mockImplementationOnce(async (params: unknown) => {
    const ctx = (params as { context: Helpers }).context;
    got.key = ctx.resolveApiKeyFromConfigAndStore({ providerIds: [PROVIDER] });
    got.refKey = await ctx.resolveApiKey({ providerIds: [PROVIDER] });
    got.oauth = await ctx.resolveOAuthToken();
    return null;
  });
  await resolveProviderAuths({ providers: [PROVIDER] });
  expect(spies.usageAuthWithPlugin).toHaveBeenCalled();
  return got;
}

describe("a third-party usage plugin and an account off in Arc", () => {
  beforeEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    spies.usageAuthWithPlugin.mockReset();
    spies.usageAuthWithPlugin.mockResolvedValue(null);
    spies.resolveApiKeyForProfile.mockClear();
  });

  afterEach(() => {
    fs.rmSync(resolveAuthStorePath(), { force: true });
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("is handed the next stored key, never the off account's", async () => {
    useStore({
      version: 1,
      profiles: {
        [OFF]: { type: "api_key", provider: PROVIDER, key: "fixture-off-key" }, // secret-scan-ok: inert fixture
        [ON]: { type: "api_key", provider: PROVIDER, key: "fixture-on-key" }, // secret-scan-ok: inert fixture
      },
      arcUse: { [OFF]: { allowed: false, by: "operator", at: AT } },
    });
    const got = await whatThePluginGets();
    expect(got.key).toBe("fixture-on-key");
    expect(got.refKey).toBe("fixture-on-key");
  });

  it("is handed the next sign-in's token, never the off account's, and none when every account is off", async () => {
    const signIn = (accountId: string) => ({
      type: "oauth",
      provider: PROVIDER,
      access: "fixture-access", // secret-scan-ok: inert fixture
      refresh: "fixture-refresh", // secret-scan-ok: inert fixture
      expires: Date.now() + 3_600_000,
      accountId,
    });
    useStore({
      version: 1,
      profiles: { [OFF]: signIn("acct-off"), [ON]: signIn("acct-on") },
      arcUse: { [OFF]: { allowed: false, by: "operator", at: AT } },
    });
    expect((await whatThePluginGets()).oauth).toEqual({ token: `fixture-token-${ON}`, accountId: "acct-on" }); // secret-scan-ok: inert fixture
    expect(spies.resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).not.toContain(OFF);

    useStore({
      version: 1,
      profiles: { [OFF]: signIn("acct-off"), [ON]: signIn("acct-on") },
      arcUse: {
        [OFF]: { allowed: false, by: "operator", at: AT },
        [ON]: { allowed: false, by: "operator", at: AT },
      },
    });
    spies.resolveApiKeyForProfile.mockClear();
    expect((await whatThePluginGets()).oauth).toBeNull();
    expect(spies.resolveApiKeyForProfile).not.toHaveBeenCalled();
  });
});
