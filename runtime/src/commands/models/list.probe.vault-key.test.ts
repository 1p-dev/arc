import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import type { SecretRef } from "../../config/types.secrets.js";

const mocks = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  /** Which provider may read which Vault item. */
  readers: {} as Record<string, string>,
  asked: [] as Array<{ principalId: string; id: string }>,
}));

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  createVaultSecretRefResolver: (context: { principalId: string }) => async (ref: SecretRef) => {
    mocks.asked.push({ principalId: context.principalId, id: ref.id });
    if (mocks.readers[ref.id] !== context.principalId) {
      throw new Error("not allowed");
    }
    return "resolved-test-value";
  },
}));
vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: async () => [],
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => mocks.store,
}));

const { buildProbeTargets } = await import("./list.probe.js");

const vaultRef = (id: string): SecretRef => ({ source: "vault", provider: "player-one", id });

const plan = () =>
  buildProbeTargets({
    cfg: {},
    providers: ["anthropic"],
    modelCandidates: ["anthropic/claude-sonnet-4-6"],
    options: { timeoutMs: 1000, concurrency: 1, maxTokens: 16 },
  });

describe("the account check on an account whose key is in the Vault", () => {
  beforeEach(() => {
    mocks.store = { version: 1, profiles: {} };
    mocks.readers = {};
    mocks.asked = [];
  });

  it("tests an API key and a token, each read as its own provider", async () => {
    mocks.store.profiles = {
      "anthropic:key": { type: "api_key", provider: "anthropic", keyRef: vaultRef("item-key") },
      "anthropic:token": { type: "token", provider: "anthropic", tokenRef: vaultRef("item-token") },
    };
    mocks.readers = { "item-key": "provider:anthropic", "item-token": "provider:anthropic" };

    const { targets, results } = await plan();

    expect(results).toEqual([]);
    const profileIds = targets.map((target) => target.profileId ?? "").toSorted((a, b) => a.localeCompare(b));
    expect(profileIds).toEqual(["anthropic:key", "anthropic:token"]);
  });

  it("reads a router account's key from its connection, as the router", async () => {
    mocks.store.profiles = {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: vaultRef("item-new") },
      "anthropic:via:cliproxy:a1": {
        type: "api_key",
        provider: "anthropic",
        keyRef: vaultRef("item-old"),
        accountKind: "subscription",
        servedModels: ["claude-sonnet-4-6"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "sample.json",
          label: "CLIProxyAPI",
        },
      },
    };
    mocks.readers = { "item-new": "provider:cliproxy" };

    const { targets, results } = await plan();

    expect(results).toEqual([]);
    expect(targets.map((target) => target.profileId)).toEqual(["anthropic:via:cliproxy:a1"]);
    expect(mocks.asked).toEqual([{ principalId: "provider:cliproxy", id: "item-new" }]);
  });

  it("still reports a key the Vault does not give", async () => {
    mocks.store.profiles = {
      "anthropic:key": { type: "api_key", provider: "anthropic", keyRef: vaultRef("item-gone") },
    };

    const { targets, results } = await plan();

    expect(targets).toEqual([]);
    expect(results).toMatchObject([{ profileId: "anthropic:key", reasonCode: "unresolved_ref" }]);
    expect(results[0]?.error).toContain("vault:player-one:item-gone");
  });
});
