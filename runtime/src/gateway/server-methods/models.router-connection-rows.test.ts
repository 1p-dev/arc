import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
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
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "cliproxy" },
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon", provider: "cliproxy" },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "anthropic" },
  { id: "gpt-test-a", name: "A", provider: "openai" },
];

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-router-client" };

function account(provider: string, prefix: string, servedModels: string[], wireModelIds?: Record<string, string>) {
  return {
    type: "api_key",
    provider,
    keyRef: KEY_REF,
    accountKind: "subscription",
    servedModels,
    servedKinds: ["chat"],
    ...(wireModelIds ? { wireModelIds } : {}),
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `r-${prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

function routerStore(accounts: Record<string, unknown> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF }, ...accounts },
  } as unknown as AuthProfileStore;
}

async function listedProviders(catalog: ModelCatalogEntry[] = CATALOG): Promise<string[]> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => catalog } as never,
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

  it("leaves out a connection row a synced account in a real service serves", async () => {
    saveAuthProfileStore(
      routerStore({
        "anthropic:via:cliproxy:a1": account("anthropic", "a1", ["claude-opus-5-6"]),
        // Antigravity stores the base id and maps it to the router's effort-suffixed wire id.
        "google-antigravity:via:cliproxy:a2": account("google-antigravity", "a2", ["gemini-4-neon"], {
          "gemini-4-neon": "gemini-4-neon-high",
        }),
      }),
      resolvePlayerOneCodingAgentDir(),
    );
    expect(await listedProviders()).toEqual(["anthropic/claude-opus-5-6", "openai/gpt-test-a"]);
  });

  it("keeps a connection row no synced account serves (an unprefixed account's model)", async () => {
    saveAuthProfileStore(
      routerStore({ "anthropic:via:cliproxy:a1": account("anthropic", "a1", ["claude-opus-5-6"]) }),
      resolvePlayerOneCodingAgentDir(),
    );
    expect(await listedProviders()).toEqual([
      "anthropic/claude-opus-5-6",
      "cliproxy/gemini-4-neon-high",
      "openai/gpt-test-a",
    ]);
  });

  it("keeps the rows of an account whose backend maps to no service and stays under the router's provider", async () => {
    saveAuthProfileStore(
      routerStore({ "cliproxy:via:cliproxy:a3": account("cliproxy", "a3", ["claude-opus-5-6", "gemini-4-neon-high"]) }),
      resolvePlayerOneCodingAgentDir(),
    );
    expect(await listedProviders()).toEqual([
      "anthropic/claude-opus-5-6",
      "cliproxy/claude-opus-5-6",
      "cliproxy/gemini-4-neon-high",
      "openai/gpt-test-a",
    ]);
  });

  it("lists none of the connection's own rows while an account behind it is off in Arc (Use in Arc 03 row 7)", async () => {
    saveAuthProfileStore(
      {
        ...routerStore({
          "anthropic:via:cliproxy:a1": account("anthropic", "a1", ["claude-opus-5-6"]),
          "anthropic:via:cliproxy:a2": account("anthropic", "a2", ["claude-opus-5-6"]),
        }),
        arcUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: "2026-12-06T16:00:00.000Z" } },
      } as AuthProfileStore,
      resolvePlayerOneCodingAgentDir(),
    );
    // The unprefixed row no synced account serves would go to the router's plain pool, which may choose a2.
    expect(await listedProviders()).toEqual(["anthropic/claude-opus-5-6", "openai/gpt-test-a"]);
  });

  it("leaves out a router's rows for ids the catalogue retired, and keeps current and unknown ones", async () => {
    // CLIProxyAPI's built-in Claude list: Opus 4.6, Opus 4.7, Opus 5.5 and Sonnet 4.5 are superseded and Sonnet 4.6 is
    // paused, and the preview id is one the catalogue has never listed. GPT-6.3 Astra is a current manual-only row: it
    // stays.
    const served = [
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-router-only-preview",
    ];
    const catalog: ModelCatalogEntry[] = [
      ...served.map((id) => ({ id, name: id, provider: "anthropic" })),
      // An unprefixed account's rows stay on the connection: its retired ids go too.
      { id: "claude-opus-4-8", name: "claude-opus-4-8", provider: "cliproxy" },
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon", provider: "cliproxy" },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", provider: "cliproxy" },
      { id: "gpt-test-a", name: "A", provider: "openai" },
    ];
    saveAuthProfileStore(
      routerStore({ "anthropic:via:cliproxy:a1": account("anthropic", "a1", served) }),
      resolvePlayerOneCodingAgentDir(),
    );
    expect(await listedProviders(catalog)).toEqual([
      "anthropic/claude-opus-5-6",
      "anthropic/claude-router-only-preview",
      "cliproxy/gemini-4-neon-high",
      "cliproxy/gpt-6.3-astra",
      "openai/gpt-test-a",
    ]);
  });

  it("keeps a router's rows while it has no synced account, so its models stay reachable", async () => {
    saveAuthProfileStore(routerStore(), resolvePlayerOneCodingAgentDir());
    expect(await listedProviders()).toEqual([
      "anthropic/claude-opus-5-6",
      "cliproxy/claude-opus-5-6",
      "cliproxy/gemini-4-neon-high",
      "openai/gpt-test-a",
    ]);
  });

  it("drops retired and dated-superseded Claude ids on a client-key-only router with no management key", async () => {
    const olderClaudeIds = [
      "claude-3-5-haiku-20241022",
      "claude-3-7-sonnet-20250219",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-20250514",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
    ];
    const catalog: ModelCatalogEntry[] = [
      {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        provider: "cliproxy",
        canonicalRef: "anthropic/claude-haiku-5-5",
        capabilities: { agentic: "native", chat: "native" },
      },
      {
        id: "claude-sonnet-5-6",
        name: "Claude Sonnet 5.6",
        provider: "cliproxy",
        canonicalRef: "anthropic/claude-sonnet-5-6",
        capabilities: { agentic: "native", coding: "native", reasoning: "native" },
      },
      ...olderClaudeIds.map((id) => ({ id, name: id, provider: "cliproxy", maker: "anthropic" })),
    ];
    // No management key: only the client-key connection profile exists, with zero synced virtual accounts.
    saveAuthProfileStore(routerStore(), resolvePlayerOneCodingAgentDir());
    const respond = vi.fn();
    await modelsHandlers["models.list"]({
      params: {},
      respond: respond as never,
      context: { loadGatewayModelCatalog: async () => catalog } as never,
      client: null,
      req: { type: "req", id: "req-no-mgmt", method: "models.list" },
      isWebchatConnect: () => false,
    });
    const [ok, payload] = respond.mock.calls[0] as [boolean, { models: ModelCatalogEntry[] }];
    expect(ok).toBe(true);
    expect(payload.models.map((m) => `${m.provider}/${m.id}`).toSorted()).toEqual([
      "cliproxy/claude-3-7-sonnet-20250219",
      "cliproxy/claude-haiku-5-5",
      "cliproxy/claude-sonnet-5-6",
    ]);
    // The one never-catalogued id stays unknown (no canonicalRef, no capabilities) and is never marked testModel.
    const unknown = payload.models.find((m) => m.id === "claude-3-7-sonnet-20250219") as
      | (ModelCatalogEntry & { testModel?: boolean })
      | undefined;
    expect(unknown?.canonicalRef).toBeUndefined();
    expect(unknown?.capabilities).toBeUndefined();
    expect(unknown?.testModel).toBeUndefined();
  });

  it("drops retired ids on a named router instance with no management key via providers.db type", async () => {
    upsertProvider(
      {
        id: "work-router",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        discovery: true,
        enabled: true,
      },
      "connect",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "work-router:default": { type: "api_key", provider: "work-router", keyRef: KEY_REF } },
      } as unknown as AuthProfileStore,
      resolvePlayerOneCodingAgentDir(),
    );
    const catalog: ModelCatalogEntry[] = [
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", provider: "work-router" },
      { id: "claude-3-5-haiku-20241022", name: "claude-3-5-haiku-20241022", provider: "work-router" },
      { id: "claude-3-7-sonnet-20250219", name: "claude-3-7-sonnet-20250219", provider: "work-router" },
      { id: "claude-haiku-4-5-20251001", name: "claude-haiku-4-5-20251001", provider: "work-router" },
      { id: "claude-sonnet-4-20250514", name: "claude-sonnet-4-20250514", provider: "work-router" },
      { id: "claude-sonnet-4-5-20250929", name: "claude-sonnet-4-5-20250929", provider: "work-router" },
      { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6", provider: "work-router" },
      { id: "claude-sonnet-5", name: "claude-sonnet-5", provider: "work-router" },
    ];
    expect(await listedProviders(catalog)).toEqual([
      "work-router/claude-3-7-sonnet-20250219",
      "work-router/claude-sonnet-5-6",
    ]);
  });

  it("drops retired ids on router-enriched rows carrying mappingStatus, without filtering plain custom endpoints", async () => {
    upsertProvider(
      {
        id: "lan-box",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:9000/v1",
        api: "openai-completions",
        discovery: true,
        enabled: true,
      },
      "connect",
    );
    const catalog: ModelCatalogEntry[] = [
      {
        id: "claude-sonnet-5-6",
        name: "Claude Sonnet 5.6",
        provider: "custom-router",
        mappingStatus: "catalogue-match",
      },
      { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6", provider: "custom-router", mappingStatus: "unmapped" },
      {
        id: "claude-3-7-sonnet-20250219",
        name: "claude-3-7-sonnet-20250219",
        provider: "custom-router",
        mappingStatus: "unmapped",
      },
      { id: "claude-sonnet-5", name: "claude-sonnet-5", provider: "lan-box" },
    ];
    expect(await listedProviders(catalog)).toEqual([
      "custom-router/claude-3-7-sonnet-20250219",
      "custom-router/claude-sonnet-5-6",
      "lan-box/claude-sonnet-5",
    ]);
  });
});
