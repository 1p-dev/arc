import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { EasyConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));

// Every vault use is a decrypt and a synchronous audit row in the real vault;
// here it is a counted call per consumer and item.
const uses = vi.hoisted(() => [] as string[]);
vi.mock("./vault-resolution.js", () => ({
  createVaultResolverForSecretPath:
    ({ path, consumer }: { path: string; consumer?: string }) =>
    async (ref: { id: string }) => {
      uses.push(`${consumer ?? `test:${path}`} ${ref.id}`);
      return `material-${ref.id}`;
    },
  vaultConsumerForSecretPath: (path: string) => `test:${path}`,
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): EasyConfig => value as EasyConfig;
const vaultRef = (id: string) => ({ source: "vault", provider: "easy", id }) as const;

// On mai one config refresh resolved 17 vault items 285 times: each of 39
// agents' auth stores names the same seven provider items, and every use was a
// decrypt plus a synchronous audit row, inside the event-loop blocks that each
// config write caused.
describe("prepareSecretsRuntimeSnapshot - vault uses", () => {
  afterEach(() => {
    uses.length = 0;
    clearSecretsRuntimeSnapshot();
  });

  const storeFor = (): AuthProfileStore => ({
    version: 1,
    profiles: {
      "openai:default": {
        type: "api_key",
        provider: "openai",
        keyRef: vaultRef("openai-item"),
      },
    },
  });

  it("resolves an item once per consumer however many agent stores name it", async () => {
    const agentDirs = Array.from({ length: 39 }, (_, index) => `/tmp/vault-uses-agent-${index}`);
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({ talk: { apiKey: vaultRef("talk-item") } }),
      agentDirs,
      loadAuthStore: storeFor,
    });

    expect(snapshot.authStores).toHaveLength(39);
    for (const { store } of snapshot.authStores) {
      expect(store.profiles["openai:default"]).toMatchObject({ key: "material-openai-item" });
    }
    expect(snapshot.config.talk?.apiKey).toBe("material-talk-item");
    expect(uses.toSorted()).toEqual(["provider:openai openai-item", "test:talk.apiKey talk-item"]);
  });

  it("still resolves the same item separately for each consumer, and again on the next preparation", async () => {
    const config = asConfig({
      talk: { apiKey: vaultRef("shared-item") },
      messages: { tts: { elevenlabs: { apiKey: vaultRef("shared-item") } } },
    });
    await prepareSecretsRuntimeSnapshot({ config, agentDirs: ["/tmp/vault-uses-one"], loadAuthStore: storeFor });
    expect(uses.filter((use) => use.endsWith(" shared-item"))).toHaveLength(2);

    await prepareSecretsRuntimeSnapshot({ config, agentDirs: ["/tmp/vault-uses-one"], loadAuthStore: storeFor });
    expect(uses.filter((use) => use.endsWith(" shared-item"))).toHaveLength(4);
    expect(uses.filter((use) => use === "provider:openai openai-item")).toHaveLength(2);
  });
});
