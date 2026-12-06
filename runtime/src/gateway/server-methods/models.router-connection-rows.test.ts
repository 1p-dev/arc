import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { clearModelsListCacheForTests, modelsHandlers } from "./models.js";

// The router connection's own rows (one "CLIProxyAPI" group in the picker holding every model).
const CATALOG: ModelCatalogEntry[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "cliproxy" },
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon", provider: "cliproxy" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
  { id: "gpt-test-a", name: "A", provider: "openai" },
];

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-router-client" };

function routerStore(withSyncedAccount: boolean): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      ...(withSyncedAccount
        ? {
            "anthropic:via:cliproxy:a1": {
              type: "api_key",
              provider: "anthropic",
              keyRef: KEY_REF,
              accountKind: "subscription",
              servedModels: ["claude-opus-5-5"],
              servedKinds: ["chat"],
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "r1",
                label: "CLIProxyAPI",
              },
            },
          }
        : {}),
    },
  } as AuthProfileStore;
}

async function listedProviders(): Promise<string[]> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => CATALOG } as never,
    client: null,
    req: { type: "req", id: "req-list", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, { models: ModelCatalogEntry[] }];
  expect(ok).toBe(true);
  return payload.models.map((m) => `${m.provider}/${m.id}`).toSorted();
}

describe("models.list and a router connection's own rows (Option A, T-1206)", () => {
  let root: string;
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;

  beforeEach(async () => {
    tempHome = await createTempHomeEnv("models-router-rows-");
    clearConfigCache();
    clearModelsListCacheForTests();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "models-router-rows-db-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setRuntimeConfigSnapshot({ ...loadConfig(), plugins: { enabled: false } });
  });

  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    clearRuntimeAuthProfileStoreSnapshots();
    clearModelsListCacheForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("lists no rows of a router connection that has synced accounts", async () => {
    saveAuthProfileStore(routerStore(true), resolvePlayerOneCodingAgentDir());
    expect(await listedProviders()).toEqual(["anthropic/claude-opus-5-5", "openai/gpt-test-a"]);
  });

  it("keeps a router's rows while it has no synced account, so its models stay reachable", async () => {
    saveAuthProfileStore(routerStore(false), resolvePlayerOneCodingAgentDir());
    expect(await listedProviders()).toEqual([
      "anthropic/claude-opus-5-5",
      "cliproxy/claude-opus-5-5",
      "cliproxy/gemini-4-neon-high",
      "openai/gpt-test-a",
    ]);
  });
});
