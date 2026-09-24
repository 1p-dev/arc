import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderDiscoveryOrder, ProviderPlugin } from "../plugins/types.js";

// The build resolves the discovery providers ONCE (#824). It used to resolve
// them once per discovery order: four plugin snapshots, and four walks of the
// plugin roots, for one answer on the boot's warm-up path.

const resolvePluginDiscoveryProviders = vi.hoisted(() => vi.fn<() => ProviderPlugin[]>());

vi.mock("../plugins/provider-discovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-discovery.js")>();
  return { ...actual, resolvePluginDiscoveryProviders };
});

// No auth store: the providers below need no credential, and nothing here may
// read the auth store of the machine running the test.
vi.mock("./auth-profiles.js", () => ({
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
  listProfilesForProvider: () => [],
}));

const { resolveImplicitProviders } = await import("./models-config.providers.js");

const runs: string[] = [];

function fakeProvider(id: string, order: ProviderDiscoveryOrder, baseUrl: string, key = id): ProviderPlugin {
  return {
    id,
    label: id,
    auth: [],
    catalog: {
      order,
      run: async () => {
        runs.push(id);
        return { providers: { [key]: { baseUrl, models: [] } } };
      },
    },
  };
}

describe("resolveImplicitProviders", () => {
  beforeEach(() => {
    runs.length = 0;
    resolvePluginDiscoveryProviders.mockReset();
  });

  it("resolves the discovery providers once per build and runs every order", async () => {
    resolvePluginDiscoveryProviders.mockReturnValue([
      fakeProvider("late-one", "late", "http://late.invalid"),
      fakeProvider("simple-one", "simple", "http://simple.invalid"),
      fakeProvider("paired-one", "paired", "http://paired.invalid"),
      fakeProvider("profile-one", "profile", "http://profile.invalid"),
    ]);

    const providers = await resolveImplicitProviders({ agentDir: "/nonexistent-agent-dir", env: {} });

    expect(resolvePluginDiscoveryProviders).toHaveBeenCalledTimes(1);
    expect(runs).toEqual(["simple-one", "profile-one", "paired-one", "late-one"]);
    expect(providers?.["simple-one"]?.baseUrl).toBe("http://simple.invalid");
    expect(providers?.["profile-one"]?.baseUrl).toBe("http://profile.invalid");
    expect(providers?.["paired-one"]?.baseUrl).toBe("http://paired.invalid");
    expect(providers?.["late-one"]?.baseUrl).toBe("http://late.invalid");
  });

  it("keeps the order precedence: a later order overrides an earlier one for the same key", async () => {
    resolvePluginDiscoveryProviders.mockReturnValue([
      fakeProvider("from-late", "late", "http://late.invalid", "shared"),
      fakeProvider("from-simple", "simple", "http://simple.invalid", "shared"),
      fakeProvider("from-paired", "paired", "http://paired.invalid", "shared"),
    ]);

    const providers = await resolveImplicitProviders({ agentDir: "/nonexistent-agent-dir", env: {} });

    expect(resolvePluginDiscoveryProviders).toHaveBeenCalledTimes(1);
    expect(runs).toEqual(["from-simple", "from-paired", "from-late"]);
    expect(providers?.shared?.baseUrl).toBe("http://late.invalid");
  });
});
