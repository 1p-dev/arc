/**
 * The trial move end to end (T-1207, two Player One extensions): an unmoved store shaped like trial.example.com's
 * (`player-one-provider:plan-free-trial` in use, with a pin, a chat route, routing.db rows and a pool), then a real
 * boot (`startPlayerOneTrialMove`) and a real plan check, ending fully moved. The operator's own key beside it stays
 * untouched, and a second run changes nothing.
 *
 * Everything is real and on disk in a temp folder: the auth store file, routing.db, providers.db and the Vault. Only
 * the plan source is a fake (nothing reaches the platform), and the check's catalogue side effects
 * (`applyPlanModel`, `emitCatalogChanged`) are stubbed so no process-wide catalogue overlay leaks into other tests.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  playerOnePlanAccountName,
} from "../../canon/player-one-plans.js";
import type { PlayerOnePlan, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { captureEnv } from "../../test-utils/env.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { recheckAuthSingleStoreEnabled, resolveAuthStorePath } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { normalizeModelRef } from "../model-selection.js";
import { lookupMigratedProfile, readMigratedProfiles } from "../routing/migration-redirects.js";
import { readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import {
  getSessionRoute,
  readModelSwitches,
  readRoutingTable,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "../routing/store.js";
import { readPlayerOnePlanMarker, runPlayerOnePlanCheck, type PlayerOnePlanDeps } from "./player-one-plans.js";
import {
  PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
  runPlayerOneTrialMove,
  startPlayerOneTrialMove,
} from "./player-one-trial-move.js";
import { closeProvidersStore, getProvider, setProvidersDbPathForTests, upsertProvider } from "./store.js";

const OLD = "player-one-provider:plan-free-trial";
const NEW = "player-one-trial:plan-free-trial";
const OWN = "player-one-provider:default";
const SESSION = "agent:main:trial-chat";
const POOL = "trial-pool";
const NOW = 1_765_000_000_000;

// secret-scan-ok: a fake plan key and a fake own key, never sent anywhere
const PLAN_KEY = "p1-trial-key-0001";
const OWN_KEY = "sk-own-fake-0001";

const management: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:player-one-plans",
  consumer: "player-one-plans",
  purpose: "keep Player One AI plan accounts in step with the platform",
  operator: true,
};

/** The plan as the platform lists it to trial.example.com: no tier (so the trial's), its key and its model. */
const PLAN: PlayerOnePlan = {
  id: "free-trial",
  name: "Free trial",
  status: "active",
  key: PLAN_KEY,
  model: { ref: "anthropic/claude-haiku-5-5" },
  tools: [],
};

const envSnapshot = captureEnv([
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "PLAYER_ONE_TEST_ROUTING_DB",
]);

describe("the trial move on a trial.example.com-shaped install", () => {
  let root: string;
  let authPath: string;
  let itemId: string;
  let source: PlayerOnePlanSource;

  /** The plan item as the check made it before T-1207: Player One Provider's, granted to it alone. */
  async function seedVault(): Promise<void> {
    const service = await getVaultService();
    const item = await service.createItem(management, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Player One AI plan key (Free trial)",
        description:
          "The key of a Player One plan this install was given. Player One keeps it in step with the platform; " +
          "it is used only by the plan's own account.",
        tags: ["managed", "player-one-ai", "provider", "player-one-provider"],
        aliases: [OLD],
        provenance: {
          sourceType: PLAYER_ONE_PLAN_SOURCE_TYPE,
          sourceId: `${PLAYER_ONE_PLAN_SOURCE_TYPE}:free-trial`,
          sourceName: "Free trial",
          provider: "player-one-provider",
          consumers: ["provider:player-one-provider"],
          importedAt: NOW,
        },
      },
      material: Buffer.from(PLAN_KEY, "utf8"),
      accessMode: "operator-managed",
      initialAccess: "none",
    });
    itemId = item.id;
    await service.grantItem(management, {
      itemId,
      principalType: "integration",
      principalId: "provider:player-one-provider",
      actions: ["use"],
    });
  }

  /** The auth store file as trial.example.com has it: the plan account in use beside the operator's own key. */
  function seedAuthStore(): void {
    const store = {
      version: 1,
      profiles: {
        // Shaped as the check's own `planCredential` writes it, under the provider it had before the move.
        [OLD]: {
          type: "api_key",
          provider: "player-one-provider",
          keyRef: { source: "vault", provider: "player-one", id: itemId },
          metadata: {
            vaultCutover: "player-one-vault-v1",
            vaultCutoverMode: "secure",
            vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
            playerOnePlanId: "free-trial",
            displayName: playerOnePlanAccountName("Free trial"),
          },
        },
        [OWN]: { type: "api_key", provider: "player-one-provider", key: OWN_KEY },
      },
      order: { "player-one-provider": [OLD, OWN] },
      lastGood: { "player-one-provider": OLD },
      accountPlace: { [OLD]: "routable", [OWN]: "routable" },
      operatorDisabled: { [OLD]: { setAt: 1 } },
    };
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(authPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  }

  /** providers.db: Player One Provider's row with the marker of the last check (no tier, the plan's model). */
  function seedProviders(): void {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: {
          planCheck: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
            plans: [{ id: "free-trial", name: "Free trial", displayName: "Player One AI", status: "active" }],
            models: { "free-trial": { ref: "anthropic/claude-haiku-5-5", tools: [] } },
          },
        },
      },
      "plan-check",
    );
  }

  /** routing.db: a row keyed by the old trial ref, a chat pinned to it, a list naming the account, and a pool. */
  async function seedRouting(): Promise<void> {
    setModelSwitch("chat", "player-one-provider/player-one-ai", "never");
    await setSessionRoute(SESSION, { models: ["player-one-provider/player-one-ai"] }, "operator");
    writeRoutingTable({
      lists: { trial: { label: "Trial", models: [`x/y@${OLD}`, "player-one-provider/claude-opus-5-5"] } },
      rules: [],
    });
    writeAccountPool({
      id: POOL,
      name: "Trial pool",
      isDefault: false,
      accountOrder: [OLD, OWN],
      strategy: { kind: "inherit" },
    });
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-trial-move-int-"));
    const agentDir = path.join(root, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    // A per-agent store in the temp folder (as `auth-remove.router-derived.test.ts` does): the guard is read again so
    // an earlier decision in this worker cannot send the store to the canonical path.
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(root, "routing.db");
    recheckAuthSingleStoreEnabled();
    authPath = resolveAuthStorePath();
    expect(authPath.startsWith(root)).toBe(true);

    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    // The boot's move takes the default Vault (it has no overrides): point the runtime's Vault at a temp file.
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "trial-move-test-key",
        keys: { "trial-move-test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    source = { id: "fake-cloud", check: vi.fn(async () => ({ status: "ok" as const, plans: [PLAN] })) };

    await seedVault();
    seedAuthStore();
    seedProviders();
    await seedRouting();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeVaultRuntimeForTests();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    envSnapshot.restore();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The check's overrides: a fake source and the same Vault; the stores, the move included, stay real. */
  const checkDeps = (): Partial<PlayerOnePlanDeps> => ({
    getSource: () => source,
    getVaultService: () => getVaultService(),
    applyPlanModel: vi.fn(() => true),
    emitCatalogChanged: vi.fn(),
    now: () => NOW,
  });

  const readStoreFile = () => fs.readFileSync(authPath, "utf8");
  const storeOnDisk = () =>
    JSON.parse(readStoreFile()) as {
      profiles: Record<string, { provider: string; metadata?: Record<string, unknown> }>;
      order?: Record<string, string[]>;
      lastGood?: Record<string, string>;
      accountPlace?: Record<string, string>;
      operatorDisabled?: Record<string, unknown>;
    };
  const grants = async () =>
    (await (await getVaultService()).listItemGrants(management, itemId)).map((grant) => ({
      id: grant.id,
      principalType: grant.principalType,
      principalId: grant.principalId,
      effect: grant.effect,
      actions: grant.actions,
    }));
  const planItemCount = async () =>
    (await (await getVaultService()).listItems(management)).filter(
      (item) => item.metadata.provenance?.sourceType === PLAYER_ONE_PLAN_SOURCE_TYPE,
    ).length;
  const rowWithoutTime = (id: string) => {
    const row = getProvider(id);
    if (!row) {
      return undefined;
    }
    const { updatedAt: _updatedAt, ...rest } = row;
    return rest;
  };
  const snapshot = async () => ({
    storeFile: readStoreFile(),
    grants: await grants(),
    planItems: await planItemCount(),
    switches: readModelSwitches("chat"),
    session: getSessionRoute(SESSION),
    routing: readRoutingTable(),
    pool: readAccountPool(POOL),
    redirects: [...readMigratedProfiles()],
    providerRow: rowWithoutTime("player-one-provider"),
    trialRow: rowWithoutTime("player-one-trial"),
  });

  it("boot and a plan check move it whole, leave the own key alone, and a second run changes nothing", async () => {
    const ownBefore = JSON.stringify(storeOnDisk().profiles[OWN]);

    // 1. The boot's move on the plan lane, then a plan check (whose own first step is the move again).
    await startPlayerOneTrialMove();
    const result = await runPlayerOnePlanCheck({ trigger: "request" }, checkDeps());
    expect(result).toMatchObject({ status: "ok", added: [], removed: [], rotated: [] });
    expect(source.check).toHaveBeenCalledTimes(1);

    // 2. The auth store on disk: the account under Player One Trial, settings carried, the mark cleared.
    const after = storeOnDisk();
    expect(after.profiles[OLD]).toBeUndefined();
    expect(after.profiles[NEW]).toMatchObject({
      type: "api_key",
      provider: "player-one-trial",
      keyRef: { source: "vault", provider: "player-one", id: itemId },
      metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, playerOnePlanId: "free-trial" },
    });
    expect(after.profiles[NEW]?.metadata).not.toHaveProperty(PLAYER_ONE_TRIAL_MOVE_PENDING_KEY);
    expect(after.accountPlace).toEqual({ [NEW]: "routable", [OWN]: "routable" });
    expect(after.operatorDisabled).toEqual({ [NEW]: { setAt: 1 } });
    expect(after.order).toEqual({ "player-one-provider": [OWN], "player-one-trial": [NEW] });
    expect(after.lastGood).toEqual({ "player-one-trial": NEW });
    // The operator's own key is exactly as it was.
    expect(JSON.stringify(after.profiles[OWN])).toBe(ownBefore);

    // 3. The key is Player One Trial's alone.
    expect((await grants()).map((g) => [g.principalType, g.principalId, g.effect, g.actions])).toEqual([
      ["integration", "provider:player-one-trial", "allow", ["use"]],
    ]);

    // 4. routing.db: the row, the chat's route, the list and the pool name the trial; old sessions are redirected.
    expect(readModelSwitches("chat").blocked).toEqual(["player-one-trial/player-one-ai"]);
    expect(getSessionRoute(SESSION)).toEqual({ models: ["player-one-trial/player-one-ai"] });
    expect(readRoutingTable().lists?.trial?.models).toEqual([`x/y@${NEW}`, "player-one-provider/claude-opus-5-5"]);
    expect(readAccountPool(POOL)?.accountOrder).toEqual([NEW, OWN]);
    expect(lookupMigratedProfile(OLD)).toBe(NEW);

    // 5. The check wrote no second trial account or key, and the marker stays on Player One Provider's row.
    expect(Object.keys(after.profiles).filter((id) => id.includes(":plan-"))).toEqual([NEW]);
    expect(await planItemCount()).toBe(1);
    expect(readPlayerOnePlanMarker(getProvider("player-one-provider"))).toMatchObject({
      at: NOW,
      outcome: "ok",
      trigger: "request",
      plans: [{ id: "free-trial", name: "Free trial", status: "active" }],
      models: { "free-trial": { ref: "anthropic/claude-haiku-5-5", tools: [] } },
    });
    expect(readPlayerOnePlanMarker(getProvider("player-one-provider"))?.plans?.[0]).not.toHaveProperty("tier");
    expect(getProvider("player-one-trial")).toMatchObject({ id: "player-one-trial", enabled: true });
    expect(getProvider("player-one-trial")?.meta?.planCheck).toBeUndefined();

    // 6. A stored pin to the old trial ref reads as the trial's (config is never rewritten).
    expect(normalizeModelRef("player-one-provider", "player-one-ai")).toEqual({
      provider: "player-one-trial",
      model: "player-one-ai",
    });

    // 7. Again: nothing changes. `startPlayerOneTrialMove` runs once per process (its `started` promise is kept, as a
    // gateway boots once), so the second boot is stood in for by the move it runs, `runPlayerOneTrialMove()`.
    const first = await snapshot();
    expect(await runPlayerOneTrialMove()).toEqual([]);
    await runPlayerOnePlanCheck({ trigger: "request" }, checkDeps());
    expect(await snapshot()).toEqual(first);
    expect(JSON.stringify(storeOnDisk().profiles[OWN])).toBe(ownBefore);
  });
});
