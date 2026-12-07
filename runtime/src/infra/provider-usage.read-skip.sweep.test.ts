import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Use in Arc 03 row 5, end to end: a usage sweep never asks an account that is off in Arc for its token (resolving
// one may refresh the sign-in at the vendor) and never reads its meter, through the summary load (which the panel,
// placement and the cooldown meter all use) and through the cooldown meter's own per-account loader. An account Arc
// uses is still read. Claude sign-ins stand in; nothing is sent anywhere.

const spies = vi.hoisted(() => ({
  resolveApiKeyForProfile: vi.fn(async (params: { profileId: string }) => ({
    apiKey: `fixture-token-${params.profileId}`, // secret-scan-ok: inert fixture
    provider: "anthropic",
  })),
  snapshotWithPlugin: vi.fn(async (_params: { context: { accountId?: string } }) => ({
    provider: "anthropic",
    displayName: "Claude",
    windows: [{ label: "Week", usedPercent: 21 }],
  })),
}));

vi.mock("../agents/auth-profiles/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/oauth.js")>()),
  resolveApiKeyForProfile: spies.resolveApiKeyForProfile,
}));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageSnapshotWithPlugin: spies.snapshotWithPlugin,
}));

const { clearRuntimeAuthProfileStoreSnapshots, replaceRuntimeAuthProfileStoreSnapshots } =
  await import("../agents/auth-profiles.js");
const { resolveAuthStorePath } = await import("../agents/auth-profiles/paths.js");
const { resolveAccountUsageProvider } = await import("../agents/cooldown/usage-provider.js");
const { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } = await import("./provider-usage.load.js");

const NOW = Date.parse("2026-12-06T23:30:00Z");
const OFF = "anthropic:off";
const ON = "anthropic:on";

const signIn = (accountId: string) => ({
  type: "oauth",
  provider: "anthropic",
  access: "fixture-access", // secret-scan-ok: inert fixture
  refresh: "fixture-refresh", // secret-scan-ok: inert fixture
  expires: NOW + 3_600_000,
  accountId,
});

const store = {
  version: 1,
  profiles: { [OFF]: signIn("acct-off"), [ON]: signIn("acct-on") },
  arcUse: { [OFF]: { allowed: false, by: "operator", at: "2026-12-06T22:00:00.000Z" } },
};

const askedFor = () => spies.resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId);
const readFor = () => spies.snapshotWithPlugin.mock.calls.map(([params]) => params.context.accountId);

describe("a usage sweep and an account off in Arc", () => {
  beforeEach(() => {
    spies.resolveApiKeyForProfile.mockClear();
    spies.snapshotWithPlugin.mockClear();
    resetProviderUsageSummaryCacheForTests();
    // The switches are read from disk over the runtime snapshot, so the store sits in both (the test's own home).
    replaceRuntimeAuthProfileStoreSnapshots([{ store: store as never }]);
    const file = resolveAuthStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(store));
  });

  afterEach(() => {
    fs.rmSync(resolveAuthStorePath(), { force: true });
    clearRuntimeAuthProfileStoreSnapshots();
    resetProviderUsageSummaryCacheForTests();
  });

  it("through the summary load: no token asked for and no read for it, while the other account is read", async () => {
    const fetchFn = vi.fn(async () => new Response("{}")) as unknown as typeof fetch;
    const summary = await loadProviderUsageSummary({ providers: ["anthropic"], config: {}, now: NOW, fetch: fetchFn });

    expect(askedFor()).not.toContain(OFF);
    expect(readFor()).not.toContain("acct-off");
    expect(readFor()).toContain("acct-on");
    expect(JSON.stringify((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls)).not.toContain("acct-off");
    const byProfile = new Map(summary.providers.map((p) => [p.profileId, p]));
    expect(byProfile.get(OFF)).toMatchObject({ error: "Usage not read: not used in Arc", windows: [] });
    expect(byProfile.get(ON)?.windows).toEqual([{ label: "Week", usedPercent: 21 }]);
  });

  it("through the cooldown meter's per-account loader: likewise", async () => {
    const off = resolveAccountUsageProvider({ provider: "anthropic", profileId: OFF, store: store as never });
    const snapshot = await off?.getUsageNow(NOW, { force: true });

    expect(askedFor()).not.toContain(OFF);
    expect(readFor()).not.toContain("acct-off");
    expect(snapshot).toMatchObject({ error: "Usage not read: not used in Arc" });
  });
});
