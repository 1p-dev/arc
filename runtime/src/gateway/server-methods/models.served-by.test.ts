import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setModelSwitch, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { clearConfigCache } from "../../config/config.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { clearModelsListCacheForTests, modelsHandlers } from "./models.js";
import type { GatewayRequestContext } from "./types.js";

const HOUR = 60 * 60 * 1000;
const AT = "2026-12-07T11:51:40.000Z";

type ListedRow = {
  provider: string;
  id: string;
  billing?: string;
  allowAccounts?: Array<{ id: string; label: string; setAt?: string }>;
  off?: boolean;
  servedBy?: { profileId: string; label: string; billing: string };
  servingRefusal?: { code: string; message: string; placedLabel?: string; keptOutLabel?: string };
  verdict?: {
    automatic: boolean;
    pickable: boolean;
    enabled: boolean;
    canBill: boolean;
    billingPhrase: string;
    reason: string;
    explanation: string;
  };
};

let tempDir: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-models-served-by-"));
  prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
  process.env.PLAYER_ONE_AGENT_DIR = tempDir;
  clearConfigCache();
  clearRuntimeAuthProfileStoreSnapshots();
  closePlayerOneDb();
  resetRoutingDbDegradedWarnForTests();
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  setProvidersDbPathForTests(path.join(tempDir, "providers.db"));
  clearModelsListCacheForTests();
});

afterEach(() => {
  clearModelsListCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  closePlayerOneDb();
  resetRoutingDbDegradedWarnForTests();
  clearConfigCache();
  if (prevAgentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function listModels(catalog: ModelCatalogEntry[], params: Record<string, unknown> = {}): Promise<ListedRow[]> {
  let rows: ListedRow[] = [];
  await modelsHandlers["models.list"]({
    params,
    context: { loadGatewayModelCatalog: async () => catalog } as unknown as GatewayRequestContext,
    respond: (ok: boolean, payload: unknown) => {
      expect(ok).toBe(true);
      rows = (payload as { models?: ListedRow[] } | undefined)?.models ?? [];
    },
  } as unknown as Parameters<(typeof modelsHandlers)["models.list"]>[0]);
  return rows;
}

async function getModel(
  catalog: ModelCatalogEntry[],
  params: { provider: string; id: string; poolId?: string },
): Promise<ListedRow | null> {
  let model: ListedRow | null = null;
  await modelsHandlers["models.get"]({
    params,
    context: { loadGatewayModelCatalog: async () => catalog } as unknown as GatewayRequestContext,
    respond: (ok: boolean, payload: unknown) => {
      expect(ok).toBe(true);
      model = (payload as { model?: ListedRow | null } | undefined)?.model ?? null;
    },
  } as unknown as Parameters<(typeof modelsHandlers)["models.get"]>[0]);
  return model;
}

describe("models.list names the accounts allowing a model that bills covers", () => {
  it("omits allowAccounts for a switched-on account whose per-use model no longer waits for a separate yes", async () => {
    upsertProvider({ id: "my-router", type: "custom", enabled: true, discovery: false }, "operator");
    const [other, on] = ["my-router:a-other", "my-router:b-on"];
    const key = (displayName: string) =>
      ({ type: "api_key", provider: "my-router", key: "fixture-router", metadata: { displayName } }) as const; // secret-scan-ok
    const flat = { default: { mode: "flat_rate", by: "operator", at: AT } } as const;
    saveAuthProfileStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: { [other]: key("Travel router"), [on]: key("Studio router") },
      order: { "my-router": [other, on] },
      accountPlace: { [other]: "not_routable", [on]: "routable" },
      accountYes: { [on]: { chat: { by: "operator", at: 1, via: "page", phrase: "in_your_plan" } } },
      ownerBilling: {
        [other]: flat,
        [on]: { ...flat, models: { paid: { mode: "pay_per_use", by: "operator", at: AT } } },
      },
    });

    const rows = await listModels([
      { id: "paid", name: "Paid", provider: "my-router" },
      { id: "flat", name: "Flat", provider: "my-router" },
    ]);
    expect(rows.find((row) => row.id === "paid")).not.toHaveProperty("allowAccounts");
    expect(rows.find((row) => row.id === "flat")).not.toHaveProperty("allowAccounts");
  });

  it("names an off account that still waits for its own yes, and none for a model that waits for no yes", async () => {
    upsertProvider({ id: "my-router", type: "custom", enabled: true, discovery: false }, "operator");
    const waiting = "my-router:b-off";
    const key = (displayName: string) =>
      ({ type: "api_key", provider: "my-router", key: "fixture-router", metadata: { displayName } }) as const; // secret-scan-ok
    const flat = { default: { mode: "flat_rate", by: "operator", at: AT } } as const;
    saveAuthProfileStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: { [waiting]: key("Studio router") },
      order: { "my-router": [waiting] },
      accountPlace: { [waiting]: "not_routable" },
      ownerBilling: {
        [waiting]: { ...flat, models: { paid: { mode: "pay_per_use", by: "operator", at: AT } } },
      },
    });

    const rows = await listModels([
      { id: "paid", name: "Paid", provider: "my-router" },
      { id: "flat", name: "Flat", provider: "my-router" },
    ]);
    expect(rows.find((row) => row.id === "paid")?.allowAccounts).toEqual([
      { id: waiting, label: "Studio router", setAt: AT },
    ]);
    expect(rows.find((row) => row.id === "flat")).not.toHaveProperty("allowAccounts");
  });
});

describe("T-1207: models.list and models.get name the serving account from the #1049 decider", () => {
  const GROK_CATALOG: ModelCatalogEntry[] = [{ id: "grok-4.7", name: "Grok 4.7", provider: "xai" }];

  it("Frank's case: sign-in off in Arc beside an only-when-picked key names no key, carries the refusal, and stops pooling the off sign-in for billing", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default": {
          type: "oauth",
          provider: "xai",
          access: "tok-sub", // secret-scan-ok
          refresh: "ref-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          metadata: { displayName: "me@" },
        },
        "xai:api-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-test-key", // secret-scan-ok
        },
      },
      accountPlace: {
        "xai:default": "routable",
        "xai:api-key": "not_routable",
      },
      arcUse: {
        "xai:default": { allowed: false, by: "operator", at: AT },
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);

    const [listed] = await listModels(GROK_CATALOG);
    expect(listed).toBeDefined();
    expect(listed.servedBy).toBeUndefined();
    expect(listed.servingRefusal).toEqual({
      code: "only_when_picked",
      placedLabel: "xAI (me@)",
      keptOutLabel: "xAI (API key)",
      message: "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    });
    expect(listed.billing).toBe("pay_per_use");
    expect(listed.off).toBe(false);
    expect(listed.verdict).toMatchObject({
      automatic: false,
      pickable: false,
      enabled: true,
      explanation: listed.servingRefusal?.message,
    });

    const single = await getModel(GROK_CATALOG, { provider: "xai", id: "grok-4.7" });
    expect(single?.servedBy).toBeUndefined();
    expect(single?.servingRefusal).toEqual(listed.servingRefusal);
    expect(single?.billing).toBe("pay_per_use");
  });

  it("plain case: sign-in on in Arc beside an only-when-picked key names the sign-in with in_your_plan billing and no refusal", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default": {
          type: "oauth",
          provider: "xai",
          access: "tok-sub", // secret-scan-ok
          refresh: "ref-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          metadata: { displayName: "me@" },
        },
        "xai:api-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-test-key", // secret-scan-ok
        },
      },
      accountPlace: {
        "xai:default": "routable",
        "xai:api-key": "not_routable",
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);

    const [listed] = await listModels(GROK_CATALOG);
    expect(listed.servedBy).toEqual({
      profileId: "xai:default",
      label: "xAI (me@)",
      billing: "in_your_plan",
    });
    expect(listed.servingRefusal).toBeUndefined();
    expect(listed.billing).toBe("in_your_plan");
    expect(listed.verdict).toMatchObject({ automatic: true, pickable: true, enabled: true });

    const single = await getModel(GROK_CATALOG, { provider: "xai", id: "grok-4.7" });
    expect(single?.servedBy).toEqual(listed.servedBy);
    expect(single?.servingRefusal).toBeUndefined();
  });

  it("names the plan behind a router's account, and none where the router says none", async () => {
    upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
    const planOf = async (plan?: string) => {
      const profileId = "openai-codex:via:cliproxy:a6";
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            [profileId]: {
              type: "api_key",
              provider: "openai-codex",
              key: "router-key", // secret-scan-ok
              accountKind: "subscription",
              servedModels: ["gpt-fixture"],
              servedKinds: ["chat"],
              ...(plan ? { display: { plan } } : {}),
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a6",
                ref: "a6-ref",
                label: "CLIProxyAPI",
              },
            },
          },
          accountPlace: { [profileId]: "routable" },
        } as AuthProfileStore,
        tempDir,
      );
      clearModelsListCacheForTests();
      const [row] = await listModels([
        { provider: "openai-codex", id: "gpt-fixture", name: "GPT Fixture" } as ModelCatalogEntry,
      ]);
      return row?.servedBy;
    };
    expect(await planOf("plus")).toMatchObject({ profileId: "openai-codex:via:cliproxy:a6", plan: "ChatGPT Plus" });
    expect(await planOf()).not.toHaveProperty("plan");
  });

  it("names a Claude plan the last usage read stored for this router account, and never another account's", async () => {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    const profileId = "anthropic:via:cliproxy:a2";
    const planOf = async (viaRef: string, accountKind = "subscription") => {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            [profileId]: {
              type: "api_key",
              provider: "anthropic",
              key: "router-key", // secret-scan-ok
              accountKind,
              servedModels: ["claude-fixture"],
              servedKinds: ["chat"],
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a2",
                ref: "a2-ref",
                label: "CLIProxyAPI",
              },
            },
          },
          accounts: { [profileId]: { planLabel: "Claude Max 20x", details: { viaRef } } },
          accountPlace: { [profileId]: "routable" },
        } as AuthProfileStore,
        tempDir,
      );
      clearModelsListCacheForTests();
      const [row] = await listModels([
        { provider: "anthropic", id: "claude-fixture", name: "Claude Fixture" } as ModelCatalogEntry,
      ]);
      expect(row?.servedBy?.profileId).toBe(profileId);
      return (row?.servedBy as { plan?: string } | undefined)?.plan;
    };
    expect(await planOf("a2-ref")).toBe("Claude Max 20x");
    expect(await planOf("another-ref")).toBeUndefined();
    expect(await planOf("a2-ref", "api")).toBeUndefined();
  });

  it("Mai's edge rule: an only-when-picked pay-per-use key with no placed sibling names the key tagged pay_per_use", async () => {
    upsertProvider({ id: "openrouter", type: "openrouter", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openrouter:api": {
          type: "api_key",
          provider: "openrouter",
          key: "or-test-key", // secret-scan-ok
          metadata: { displayName: "Work key" },
        },
      },
      accountPlace: {
        "openrouter:api": "not_routable",
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);

    const [listed] = await listModels([{ id: "deepseek-v3", name: "DeepSeek V3", provider: "openrouter" }]);
    expect(listed.servedBy).toEqual({
      profileId: "openrouter:api",
      label: "OpenRouter (Work key)",
      billing: "pay_per_use",
    });
    expect(listed.servingRefusal).toBeUndefined();
    expect(listed.billing).toBe("pay_per_use");
    expect(listed.verdict?.pickable).toBe(true);
  });

  it("follows the chat's pool order when choosing servedBy", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default": {
          type: "oauth",
          provider: "xai",
          access: "tok-sub", // secret-scan-ok
          refresh: "ref-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          metadata: { displayName: "SuperGrok" },
        },
        "xai:api-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-test-key", // secret-scan-ok
          metadata: { displayName: "Billing key" },
        },
      },
      accountPlace: {
        "xai:default": "routable",
        "xai:api-key": "routable",
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);
    const keyPool = writeAccountPool({
      id: "key-pool",
      name: "Key Pool",
      isDefault: false,
      accountOrder: ["xai:api-key"],
      strategy: { kind: "inherit" },
    });

    const [inDefault] = await listModels(GROK_CATALOG);
    expect(inDefault.servedBy).toEqual({
      profileId: "xai:default",
      label: "xAI (SuperGrok)",
      billing: "in_your_plan",
    });

    const [inKeyPool] = await listModels(GROK_CATALOG, { poolId: keyPool.id });
    expect(inKeyPool.servedBy).toEqual({
      profileId: "xai:api-key",
      label: "xAI (Billing key)",
      billing: "pay_per_use",
    });
    expect(inKeyPool.billing).toBe("pay_per_use");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "never falls back to a raw UUID profile id in servedBy.label for unlabelled accounts",
    async () => {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      const uuidId = "anthropic:5eed0002-7e57-4a22-8b0b-c0ffee000002";
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [uuidId]: {
            type: "oauth",
            provider: "anthropic",
            access: "tok-claude", // secret-scan-ok
            refresh: "ref-claude", // secret-scan-ok
            expires: Date.now() + HOUR,
          },
        },
        accountPlace: { [uuidId]: "routable" },
        usageStats: {},
      };
      saveAuthProfileStore(store, tempDir);

      const [listed] = await listModels([
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
      ]);
      expect(listed.servedBy).toEqual({
        profileId: uuidId,
        label: "Claude (sign-in)",
        billing: "in_your_plan",
      });
      expect(listed.servedBy?.label).not.toContain("5eed0002");
    },
  );

  it("refuses fallback when placed sign-in is disabled or cooling beside an only-when-picked key", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const baseStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default": {
          type: "oauth",
          provider: "xai",
          access: "tok-sub", // secret-scan-ok
          refresh: "ref-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          email: "me@example.com",
        },
        "xai:api-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-pay-per-use-key", // secret-scan-ok
        },
      },
      accountPlace: {
        "xai:default": "routable",
        "xai:api-key": "not_routable",
      },
      usageStats: {},
    };

    // Case 1: operator-disabled placed sign-in beside an only-when-picked key.
    saveAuthProfileStore(
      {
        ...baseStore,
        operatorDisabled: {
          "xai:default": { setAt: Date.now() },
        },
      },
      tempDir,
    );
    clearModelsListCacheForTests();
    const [disabledRow] = await listModels(GROK_CATALOG);
    expect(disabledRow.servedBy).toBeUndefined();
    expect(disabledRow.servingRefusal).toEqual({
      code: "only_when_picked",
      message: "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
      placedLabel: "xAI (sign-in)",
      keptOutLabel: "xAI (API key)",
    });
    expect(disabledRow.verdict?.pickable).toBe(false);
    expect(disabledRow.verdict?.automatic).toBe(false);

    // Case 2: cooling placed sign-in beside an only-when-picked key.
    saveAuthProfileStore(
      {
        ...baseStore,
        usageStats: {
          "xai:default": { cooldownUntil: Date.now() + HOUR },
        },
      },
      tempDir,
    );
    clearModelsListCacheForTests();
    const [coolingRow] = await listModels(GROK_CATALOG);
    expect(coolingRow.servedBy).toBeUndefined();
    expect(coolingRow.servingRefusal).toEqual({
      code: "only_when_picked",
      message: "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
      placedLabel: "xAI (sign-in)",
      keptOutLabel: "xAI (API key)",
    });
    expect(coolingRow.verdict?.pickable).toBe(false);

    // Case 3: operator-disabled lone sign-in (no kept-out sibling) never emits servedBy for the disabled account.
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "xai:default": baseStore.profiles["xai:default"],
        },
        operatorDisabled: {
          "xai:default": { setAt: Date.now() },
        },
        usageStats: {},
      },
      tempDir,
    );
    clearModelsListCacheForTests();
    const [loneDisabledRow] = await listModels(GROK_CATALOG);
    expect(loneDisabledRow.servedBy).toBeUndefined();
    expect(loneDisabledRow.servingRefusal).toBeUndefined();
    expect(loneDisabledRow.verdict?.pickable).toBe(false);
  });

  it("omits servedBy and servingRefusal when all accounts are off in Arc or the model is switched off", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default": {
          type: "oauth",
          provider: "xai",
          access: "tok-sub", // secret-scan-ok
          refresh: "ref-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
        },
      },
      arcUse: {
        "xai:default": { allowed: false, by: "operator", at: AT },
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);

    const [allOff] = await listModels(GROK_CATALOG);
    expect(allOff.servedBy).toBeUndefined();
    expect(allOff.servingRefusal).toBeUndefined();
    expect(allOff.off).toBe(true);
    expect(allOff.verdict?.reason).toBe("not_used_in_arc");

    // Turn account back on, switch model off for chat: servedBy stays omitted.
    saveAuthProfileStore({ ...store, arcUse: { "xai:default": { allowed: true, by: "operator", at: AT } } }, tempDir);
    setModelSwitch("chat", "xai/grok-4.7", "off");
    clearModelsListCacheForTests();
    const [modelOff] = await listModels(GROK_CATALOG);
    expect(modelOff.servedBy).toBeUndefined();
    expect(modelOff.servingRefusal).toBeUndefined();
    expect(modelOff.off).toBe(true);
  });

  it("scopes servingRefusal wording to the requested pool across two pools", async () => {
    upsertProvider({ id: "xai", type: "xai", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai:default-sub": {
          type: "oauth",
          provider: "xai",
          access: "tok-default-sub", // secret-scan-ok
          refresh: "ref-default-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          metadata: { displayName: "Default SuperGrok" },
        },
        "xai:g1-sub": {
          type: "oauth",
          provider: "xai",
          access: "tok-g1-sub", // secret-scan-ok
          refresh: "ref-g1-sub", // secret-scan-ok
          expires: Date.now() + HOUR,
          metadata: { displayName: "G1 SuperGrok" },
        },
        "xai:g1-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-g1-key", // secret-scan-ok
          metadata: { displayName: "G1 Billing Key" },
        },
      },
      accountPlace: {
        "xai:default-sub": "routable",
        "xai:g1-sub": "routable",
        "xai:g1-key": "not_routable",
      },
      usageStats: {},
    };
    saveAuthProfileStore(store, tempDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["xai:default-sub"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["xai:g1-key"],
      strategy: { kind: "inherit" },
    });
    clearModelsListCacheForTests();

    // Case 1: G1 holds only a kept-out key while Default holds a placed sign-in.
    // G1's refusal names only G1's key, never Default's sign-in.
    const [g1ListRow] = await listModels(GROK_CATALOG, { poolId: "g1" });
    expect(g1ListRow.servedBy).toBeUndefined();
    expect(g1ListRow.servingRefusal).toEqual({
      code: "only_when_picked",
      message: "xAI (G1 Billing Key) is used for chat only when you pick it.",
      keptOutLabel: "xAI (G1 Billing Key)",
    });
    expect(g1ListRow.servingRefusal?.message).not.toContain("Default SuperGrok");

    const g1GetRow = await getModel(GROK_CATALOG, { provider: "xai", id: "grok-4.7", poolId: "g1" });
    expect(g1GetRow?.servingRefusal).toEqual(g1ListRow.servingRefusal);

    // Case 2: G1 also has its own disabled placed sign-in beside its kept-out key.
    // G1's refusal names G1's sign-in and G1's key, never Default's sign-in.
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["xai:g1-sub", "xai:g1-key"],
      strategy: { kind: "inherit" },
    });
    saveAuthProfileStore(
      {
        ...store,
        operatorDisabled: {
          "xai:g1-sub": { setAt: Date.now() },
        },
      },
      tempDir,
    );
    clearModelsListCacheForTests();
    const [g1DisabledRow] = await listModels(GROK_CATALOG, { poolId: "g1" });
    expect(g1DisabledRow.servedBy).toBeUndefined();
    expect(g1DisabledRow.servingRefusal).toEqual({
      code: "only_when_picked",
      message:
        "xAI (G1 SuperGrok) can't serve this right now. xAI (G1 Billing Key) is used for chat only when you pick it.",
      placedLabel: "xAI (G1 SuperGrok)",
      keptOutLabel: "xAI (G1 Billing Key)",
    });
    expect(g1DisabledRow.servingRefusal?.message).not.toContain("Default SuperGrok");

    // Default still serves via Default SuperGrok.
    const [defaultRow] = await listModels(GROK_CATALOG, { poolId: "default" });
    expect(defaultRow.servedBy).toEqual({
      profileId: "xai:default-sub",
      label: "xAI (Default SuperGrok)",
      billing: "in_your_plan",
    });
  });
});
