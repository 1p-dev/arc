import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));

// The runtime's own loader, counted. Agent dirs `shared-*` name one store file, as every dir does under single store.
const loads = vi.hoisted(() => [] as string[]);
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  loadAuthProfileStoreForSecretsRuntime: (agentDir?: string): AuthProfileStore => {
    loads.push(agentDir ?? "");
    return { version: 1, profiles: { "openai:default": { type: "api_key", provider: "openai", key: "k" } } }; // secret-scan-ok: fixture
  },
}));
vi.mock("../agents/auth-profiles/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/paths.js")>()),
  resolveAuthStorePath: (agentDir?: string) =>
    agentDir?.includes("/shared-") ? "/stores/shared/auth-profiles.json" : `${agentDir}/auth-profiles.json`,
}));

const { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } = await import("./runtime.js");

/**
 * A secrets snapshot loaded the accounts store once per configured agent dir, and on mai single store makes all of
 * them one file: about eighty loads and clones per config write (whole-scan audit, row 21). The runtime's loader is
 * now asked once per store file; every dir still gets a copy of its own.
 */
describe("prepareSecretsRuntimeSnapshot - one load per store file", () => {
  afterEach(() => {
    loads.length = 0;
    clearSecretsRuntimeSnapshot();
  });

  it("loads a store file once however many agent dirs name it, and gives each dir its own copy", async () => {
    const agentDirs = ["/tmp/shared-a", "/tmp/shared-b", "/tmp/shared-c", "/tmp/own-d"];
    const snapshot = await prepareSecretsRuntimeSnapshot({ config: {} as PlayerOneConfig, agentDirs });

    expect(loads).toEqual(["/tmp/shared-a", "/tmp/own-d"]);
    expect(snapshot.authStores.map((entry) => entry.agentDir)).toEqual(agentDirs);
    const stores = snapshot.authStores.map((entry) => entry.store);
    expect(new Set(stores).size).toBe(stores.length);
    for (const store of stores) {
      expect(store.profiles["openai:default"]).toMatchObject({ provider: "openai" });
    }
  });

  it("still asks a loader a caller hands in once per dir", async () => {
    const asked: string[] = [];
    await prepareSecretsRuntimeSnapshot({
      config: {} as PlayerOneConfig,
      agentDirs: ["/tmp/shared-a", "/tmp/shared-b"],
      loadAuthStore: (agentDir) => {
        asked.push(agentDir ?? "");
        return { version: 1, profiles: {} };
      },
    });
    expect(asked).toEqual(["/tmp/shared-a", "/tmp/shared-b"]);
    expect(loads).toEqual([]);
  });
});
