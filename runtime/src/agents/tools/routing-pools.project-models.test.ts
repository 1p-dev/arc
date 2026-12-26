import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { clearConfigCache } from "../../config/config.js";
import { clearModelsListCacheForTests, modelsHandlers } from "../../gateway/server-methods/models.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ModelCatalogEntry } from "../model-catalog.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../providers/store.js";
import { type PoolHarnessId, writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setModelSwitch, setRoutingDbPathForTests } from "../routing/store.js";
import { runRoutingPoolAction } from "./routing-pools.js";

/** `project_resources` over the gateway's own `models.list`: which models the project's pool can pay for. */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_DIR"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const CLAUDE = "anthropic/claude-opus-4-6";
const GROK = "xai/grok-4.7";
const LOCAL = "local-llm/some-model";
const PLAN = "byteplus-plan/plan-model";
// Without the plan add-on a plan sign-in does not count, so the same account is then an API key.
const ANTHROPIC_SIGN_IN = (expires: number): AuthProfileStore["profiles"][string] =>
  isOptionalAddonPresent("anthropic-subscription")
    ? { type: "oauth", provider: "anthropic", access: "tok-a", expires }
    : { type: "api_key", provider: "anthropic", key: "test-fixture-key" }; // secret-scan-ok: unit test fixture
const CATALOG: ModelCatalogEntry[] = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
  { id: "grok-4.7", name: "Grok 4.7", provider: "xai" },
  { id: "some-model", name: "Some Model", provider: "local-llm" },
  { id: "plan-model", name: "Plan Model", provider: "byteplus-plan" },
];

let scratch = "";
let accounts: AuthProfileStore;

function writePool(id: string, accountOrder: string[], allowedHarnesses: PoolHarnessId[] | null = null): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder,
    allowedHarnesses,
  });
}

/** `connected`: providers with a config row of their own. */
function writeConfig(...connected: string[]): void {
  const row = {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    models: [{ id: "some-model", name: "Some Model" }],
  };
  const providers = Object.fromEntries(connected.map((id) => [id, row]));
  fs.writeFileSync(path.join(scratch, "1p.json"), JSON.stringify({ models: { providers } }));
  clearConfigCache();
  flushRouterCaches();
  clearModelsListCacheForTests();
}

function saveAccounts(next: AuthProfileStore): void {
  accounts = next;
  saveAuthProfileStore(next, scratch);
  clearModelsListCacheForTests();
}

type Row = { model: string; routable: boolean; reason?: string };

async function modelsOn(poolId: string): Promise<Record<string, Row>> {
  const rpc = async (method: string, params: Record<string, unknown>) => {
    if (method !== "models.list") {
      return {};
    }
    let answer: unknown;
    await modelsHandlers["models.list"]({
      params,
      context: { loadGatewayModelCatalog: async () => CATALOG },
      respond: (_ok: boolean, payload: unknown) => {
        answer = payload;
      },
    } as unknown as Parameters<(typeof modelsHandlers)["models.list"]>[0]);
    return answer;
  };
  const res = await runRoutingPoolAction(
    "project_resources",
    { projectId: "proj-1" },
    {
      sessionKey: "agent:main:aa:chat-1",
      senderIsOwner: false,
      rpc: rpc as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["rpc"]>,
      readAuthStore: () => accounts,
      readProjectByIdOrName: () => ({
        status: "found",
        project: { id: "proj-1", name: "Project", allowedPools: [poolId], defaultPoolId: poolId },
      }),
      listMachineViews: () => [],
    },
  );
  expect(res).toMatchObject({ status: "ok", activePoolId: poolId });
  return Object.fromEntries((res.compatibleModels as Row[]).map((row) => [row.model, row]));
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "project-models-"));
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  process.env.PLAYER_ONE_AGENT_DIR = scratch;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(scratch, "1p.json");
  writeConfig("local-llm");
  clearRuntimeAuthProfileStoreSnapshots();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  setProvidersDbPathForTests(path.join(scratch, "providers.db"));
  flushRouterCaches();
  const expires = Date.now() + 3_600_000;
  saveAccounts({
    version: 1,
    profiles: {
      "anthropic:sub": ANTHROPIC_SIGN_IN(expires),
      "xai:sub": { type: "oauth", provider: "xai", access: "tok-x", expires },
    },
    usageStats: {},
    accountPlace: { "anthropic:sub": "routable", "xai:sub": "routable" },
  });
  writePool("default", ["anthropic:sub", "xai:sub"]);
  writePool("claude-only", ["anthropic:sub"]);
});

afterEach(() => {
  clearModelsListCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  clearConfigCache();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("project_resources: routable means the project's pool can pay for the model", () => {
  it("is true only for models an account in the pool serves, and says why for the others", async () => {
    const models = await modelsOn("claude-only");
    expect(models[CLAUDE]).toMatchObject({ routable: true });
    expect(models[CLAUDE]).not.toHaveProperty("reason");
    expect(models[GROK]).toMatchObject({ routable: false, reason: "not_in_pool" });
    expect((await modelsOn("default"))[GROK]).toMatchObject({ routable: true });
  });

  it("is false while the pool's only account for the model is off in Arc", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    saveAccounts({ ...accounts, arcUse: { "anthropic:sub": { allowed: false, by: "operator", at } } });
    expect((await modelsOn("claude-only"))[CLAUDE]).toMatchObject({ routable: false, reason: "not_used_in_arc" });
  });

  it("is true for a connected provider with no stored account where routing serves it, unless the model is blocked", async () => {
    expect((await modelsOn("default"))[LOCAL]).toMatchObject({ routable: true });
    expect((await modelsOn("claude-only"))[LOCAL]).toMatchObject({ routable: false, reason: "not_connected" });
    setModelSwitch("chat", LOCAL, "never");
    clearModelsListCacheForTests();
    expect((await modelsOn("default"))[LOCAL]).toMatchObject({ routable: false });
  });

  it("is false on a pool that doesn't allow Arc, or whose allowed harnesses can't be read", async () => {
    writePool("default", ["anthropic:sub", "xai:sub"], ["claude"]);
    for (const model of [CLAUDE, LOCAL]) {
      expect((await modelsOn("default"))[model]).toMatchObject({ routable: false, reason: "pool_harness_not_allowed" });
    }
    writePool("default", ["anthropic:sub", "xai:sub"], ["arc", "claude"]);
    expect((await modelsOn("default"))[CLAUDE]).toMatchObject({ routable: true });
    const db = new DatabaseSync(path.join(scratch, "routing.db"));
    db.prepare("UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'default'").run("{broken");
    db.close();
    clearModelsListCacheForTests();
    expect((await modelsOn("default"))[CLAUDE]).toMatchObject({
      routable: false,
      reason: "pool_allowed_harnesses_invalid",
    });
  });

  it("is true for a coding plan's model on its base provider's account only once the plan is connected", async () => {
    saveAccounts({
      ...accounts,
      profiles: { ...accounts.profiles, "byteplus:key": { type: "api_key", provider: "byteplus", key: "fixture" } },
      accountPlace: { ...accounts.accountPlace, "byteplus:key": "routable" },
    });
    writePool("default", ["anthropic:sub", "byteplus:key"]);
    expect((await modelsOn("default"))[PLAN]).toMatchObject({ routable: false, reason: "provider_not_connected" });
    writeConfig("local-llm", "byteplus-plan");
    expect((await modelsOn("default"))[PLAN]).toMatchObject({ routable: true });
  });
});
