import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  createUsageProvider,
  resolveAccountUsageProvider,
  setUsageLoaderForTests,
  type UsageSummaryLoader,
  usageProviderFor,
} from "./usage-provider.js";

const NOW = 1_700_000_000_000;

const claude: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 100, resetAt: NOW + 1_000_000 }],
};
const codex: ProviderUsageSnapshot = {
  provider: "openai-codex",
  displayName: "Codex",
  windows: [{ label: "5h", usedPercent: 20, resetAt: NOW + 1000 }],
};

/** A loader returning a fixed snapshot list, counting how many times it ran. */
function loaderReturning(...snapshots: ProviderUsageSnapshot[]) {
  let calls = 0;
  const load: UsageSummaryLoader = async () => {
    calls += 1;
    return { updatedAt: 0, providers: snapshots };
  };
  return { load, calls: () => calls };
}

describe("createUsageProvider (central orchestrator projection)", () => {
  it("delegates every read so the central loader owns cache and request policy", async () => {
    const { load, calls } = loaderReturning(claude);
    const up = createUsageProvider("anthropic", load);

    expect(await up.getUsageNow(NOW)).toEqual(claude);
    expect(await up.getUsageNow(NOW + 30_000)).toEqual(claude);
    expect(calls()).toBe(2);
  });

  it("leaves concurrent coalescing to the injected central loader", async () => {
    const { load, calls } = loaderReturning(claude);
    const up = createUsageProvider("anthropic", load);

    const [a, b] = await Promise.all([up.getUsageNow(NOW), up.getUsageNow(NOW)]);
    expect(a).toEqual(claude);
    expect(b).toEqual(claude);
    expect(calls()).toBe(2);
  });

  it("fails open on a loader error without adding a second retry policy", async () => {
    let calls = 0;
    const load: UsageSummaryLoader = async () => {
      calls += 1;
      throw new Error("boom");
    };
    const up = createUsageProvider("anthropic", load);

    expect(await up.getUsageNow(NOW)).toBeNull();
    expect(await up.getUsageNow(NOW + 1000)).toBeNull();
    expect(calls).toBe(2);
  });

  it("returns null when the provider is absent from the summary (e.g. no creds)", async () => {
    const { load } = loaderReturning(); // empty providers
    expect(await createUsageProvider("anthropic", load).getUsageNow(NOW)).toBeNull();
  });

  it("extracts the matching provider from a multi-provider summary", async () => {
    const { load } = loaderReturning(codex, claude);
    expect(await createUsageProvider("anthropic", load).getUsageNow(NOW)).toEqual(claude);
  });
});

describe("usageProviderFor (the meter gate)", () => {
  afterEach(() => setUsageLoaderForTests(null));

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "links a usage provider for meter providers and null for the rest",
    () => {
      expect(usageProviderFor("anthropic")).not.toBeNull();
      expect(usageProviderFor("openai-codex")).not.toBeNull();
      expect(usageProviderFor("kimi")).not.toBeNull();
      expect(usageProviderFor("kimi-code")).not.toBeNull();
      expect(usageProviderFor("xai")).not.toBeNull();
      expect(usageProviderFor("moonshot")).toBeNull();
      expect(usageProviderFor("openrouter")).toBeNull();
      expect(usageProviderFor("google")).toBeNull();
      expect(usageProviderFor("openai")).toBeNull();
    },
  );

  it("memoises one projection per provider", () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [] }));
    expect(usageProviderFor("anthropic")).toBe(usageProviderFor("anthropic"));
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "routes getUsageNow through the injected loader",
    async () => {
      setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [claude] }));
      const up = usageProviderFor("anthropic");
      expect(await up?.getUsageNow(NOW)).toEqual(claude);
    },
  );
});

describe("resolveAccountUsageProvider (per-account meter)", () => {
  afterEach(() => {
    setUsageLoaderForTests(null);
  });

  function makeStore(): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "key-default" },
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "key-work" },
        "kimi:default": { type: "api_key", provider: "kimi", key: "kimi-key" },
        "moonshot:default": { type: "api_key", provider: "moonshot", key: "moonshot-key" },
        "openrouter:default": { type: "api_key", provider: "openrouter", key: "or" },
        "xai:default": { type: "oauth", provider: "xai", access: "oauth-access", refresh: "r", expires: NOW * 2 },
        "xai:api-key": { type: "api_key", provider: "xai", key: "xai-inference-key" },
      },
      usageStats: {},
    };
  }

  it("returns null for a provider with no usage meter (-> generic burst path)", () => {
    expect(
      resolveAccountUsageProvider({
        provider: "openrouter",
        profileId: "openrouter:default",
        store: makeStore(),
      }),
    ).toBeNull();
    expect(
      resolveAccountUsageProvider({
        provider: "moonshot",
        profileId: "moonshot:default",
        store: makeStore(),
      }),
    ).toBeNull();
    expect(
      resolveAccountUsageProvider({
        provider: "kimi",
        profileId: "kimi:default",
        store: makeStore(),
      }),
    ).not.toBeNull();
  });

  it("meters an xAI sign-in but sends an xAI API key down the generic path, never to the billing read", () => {
    const store = makeStore();
    expect(resolveAccountUsageProvider({ provider: "xai", profileId: "xai:default", store })).not.toBeNull();
    expect(resolveAccountUsageProvider({ provider: "xai", profileId: "xai:api-key", store })).toBeNull();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "reads ONLY the failing account, supplying that account's own token as auth",
    async () => {
      let capturedAuth: unknown;
      setUsageLoaderForTests(async (opts) => {
        capturedAuth = (opts as { auth?: unknown })?.auth;
        return { updatedAt: 0, providers: [claude] };
      });

      const up = resolveAccountUsageProvider({
        provider: "anthropic",
        profileId: "anthropic:work",
        store: makeStore(),
      });
      expect(await up?.getUsageNow(NOW)).toEqual(claude);
      // The auth scopes the read to the failing account, with its own resolved token.
      expect(capturedAuth).toEqual([
        expect.objectContaining({
          provider: "anthropic",
          profileId: "anthropic:work",
          token: "key-work",
        }),
      ]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "marks a stored key of an api-key provider as a key account, and nothing else (B-5b)",
    async () => {
      const captured: unknown[] = [];
      setUsageLoaderForTests(async (opts) => {
        captured.push((opts as { auth?: unknown[] })?.auth?.[0]);
        return { updatedAt: 0, providers: [] };
      });
      const store = makeStore();

      await resolveAccountUsageProvider({ provider: "kimi", profileId: "kimi:default", store })?.getUsageNow(NOW);
      // Anthropic meters sign-ins (authMode "oauth-accounts"): its key is not a usage key account.
      await resolveAccountUsageProvider({ provider: "anthropic", profileId: "anthropic:work", store })?.getUsageNow(
        NOW,
      );
      await resolveAccountUsageProvider({ provider: "xai", profileId: "xai:default", store })?.getUsageNow(NOW);

      expect(captured).toEqual([
        expect.objectContaining({ profileId: "kimi:default", credentialType: "api_key" }),
        expect.not.objectContaining({ credentialType: expect.anything() }),
        expect.not.objectContaining({ credentialType: expect.anything() }),
      ]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "gives each account an independent projection without cross-contamination",
    async () => {
      const calls: Record<string, number> = {};
      setUsageLoaderForTests(async (opts) => {
        const pid = (opts as { auth?: Array<{ profileId?: string }> })?.auth?.[0]?.profileId ?? "?";
        calls[pid] = (calls[pid] ?? 0) + 1;
        return { updatedAt: 0, providers: [claude] };
      });

      const store = makeStore();
      const work = resolveAccountUsageProvider({
        provider: "anthropic",
        profileId: "anthropic:work",
        store,
      });
      const def = resolveAccountUsageProvider({
        provider: "anthropic",
        profileId: "anthropic:default",
        store,
      });
      expect(work).not.toBe(def);

      await work?.getUsageNow(NOW);
      await def?.getUsageNow(NOW);
      await work?.getUsageNow(NOW + 30_000);

      expect(calls["anthropic:work"]).toBe(2);
      expect(calls["anthropic:default"]).toBe(1);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "supplies an empty token when the account has no resolvable credential (fail-open)",
    async () => {
      let capturedAuth: unknown;
      setUsageLoaderForTests(async (opts) => {
        capturedAuth = (opts as { auth?: unknown })?.auth;
        return { updatedAt: 0, providers: [] };
      });

      // A connected-but-unknown profile (no stored credential) -> no token.
      const up = resolveAccountUsageProvider({
        provider: "anthropic",
        profileId: "anthropic:ghost",
        store: makeStore(),
      });
      // No snapshot -> evaluate finds no bounded window -> generic burst path.
      expect(await up?.getUsageNow(NOW)).toBeNull();
      expect(capturedAuth).toEqual([expect.objectContaining({ profileId: "anthropic:ghost", token: "" })]);
    },
  );
});
